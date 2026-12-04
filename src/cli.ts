#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG, loadConfig } from './core/config.js';
import { Logger } from './core/logger.js';
import { resolveSafePath } from './core/security.js';
import type { LatticeConfig, Severity } from './core/types.js';
import { buildContextBundle } from './graph/bundle.js';
import { buildDependencyGraph, findShortestPath } from './graph/graph-engine.js';
import { analyzeImpact } from './graph/impact.js';
import { resolveRepositoryEdges } from './graph/resolver.js';
import { hybridSearch } from './graph/search.js';
import { formatAuditReport, type AuditOutputFormat } from './guardrails/formatters.js';
import { hasFailingDiagnostics, runAudit } from './guardrails/runner.js';
import { indexRepository } from './indexer/indexer.js';
import { runMcpStdioServer } from './mcp/server.js';
import { parseDocument } from './parsers/registry.js';
import { startHttpServer } from './server/http-server.js';
import { LatticeDatabase } from './storage/database.js';
import { LatticeRepository } from './storage/repository.js';

const VERSION = '1.0.0';

const HELP_TEXT = `
LatticeMCP v${VERSION} — Local-first Vectorless Structural Code Intelligence & Guardrails

Usage:
  lattice <command> [args] [options]

Commands:
  init                       Create default lattice.config.json in target repo
  index [path]               Index repository AST, symbols, chunks & dependency graph
  search <query>             Hybrid search (FTS5 BM25 + exact + PageRank)
  impact <target>            Transitive blast-radius & risk score for a file or symbol
  path <from> <to>           Shortest directed dependency path between two files
  bundle <query>             Assemble token-budgeted context bundle
  audit                      Run deterministic architecture, complexity & security guardrails
  serve                      Start local HTTP API & Interactive Graph Explorer UI
  mcp                        Start MCP JSON-RPC 2.0 server over stdio
  doctor                     Verify Node runtime, SQLite FTS5, config & index integrity

Options:
  --root <dir>               Repository root (default: cwd)
  --force                    Force full re-index ignoring SHA-256 cache
  --json                     Output machine-readable JSON
  --format <fmt>             Audit output format: text | json | markdown | sarif
  --fail-on <sev>            Audit exit-1 threshold: none | error | warning | info
  --tokens <n>               Max token budget for bundle (default: 4000)
  --limit <n>                Max search hits (default: 15)
  --port <n>                 HTTP server port (default: 4173)
  --host <addr>              HTTP server host (default: 127.0.0.1)
  -h, --help                 Show help
  -v, --version              Show version
`;

interface ParsedCli {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set(['root', 'format', 'fail-on', 'tokens', 'limit', 'port', 'host']);
const BOOL_FLAGS = new Set(['help', 'h', 'version', 'v', 'force', 'json']);

export function parseCliArgs(argv: string[]): ParsedCli {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '-h') {
      flags.help = true;
    } else if (token === '-v') {
      flags.version = true;
    } else if (token.startsWith('--')) {
      parseLongFlag(token, argv, () => argv[++i], flags);
    } else if (token.startsWith('-') && token.length > 1) {
      throw new Error(`Unknown flag: ${token}`);
    } else {
      positionals.push(token);
    }
  }

  return { command: positionals.shift() ?? '', positionals, flags };
}

function parseLongFlag(
  token: string,
  _argv: string[],
  nextVal: () => string | undefined,
  flags: Record<string, string | boolean>,
): void {
  const eqIdx = token.indexOf('=');
  const key = eqIdx !== -1 ? token.slice(2, eqIdx) : token.slice(2);
  if (eqIdx !== -1) {
    if (!VALUE_FLAGS.has(key)) throw new Error(`Unknown flag: --${key}`);
    flags[key] = token.slice(eqIdx + 1);
    return;
  }
  if (BOOL_FLAGS.has(key)) {
    flags[key] = true;
    return;
  }
  if (VALUE_FLAGS.has(key)) {
    const next = nextVal();
    if (next === undefined || next.startsWith('-')) {
      throw new Error(`Flag --${key} requires a value.`);
    }
    flags[key] = next;
    return;
  }
  throw new Error(`Unknown flag: --${key}`);
}

function openWorkspace(rootDir: string) {
  const config = loadConfig(rootDir);
  const dbPath = resolveSafePath(rootDir, config.dbPath, { mustExist: false });
  const db = new LatticeDatabase(dbPath);
  const repo = new LatticeRepository(db);
  return { config, db, repo };
}

function runDoctor(rootDir: string, asJson: boolean): number {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [
    {
      name: 'Node.js >= 22.13',
      ok: Number(process.versions.node.split('.')[0]) >= 22,
      detail: `v${process.versions.node}`,
    },
  ];

  try {
    const mem = new LatticeDatabase(':memory:');
    mem.db.exec("CREATE VIRTUAL TABLE _probe USING fts5(x); INSERT INTO _probe VALUES ('ok');");
    const r = mem.db.prepare("SELECT bm25(_probe) AS s FROM _probe WHERE _probe MATCH 'ok'").get();
    mem.close();
    checks.push({ name: 'node:sqlite + FTS5/BM25', ok: Boolean(r), detail: 'operational' });
  } catch (err) {
    checks.push({ name: 'node:sqlite + FTS5/BM25', ok: false, detail: (err as Error).message });
  }

  let configOk = true;
  let configDetail = 'default/valid';
  try {
    loadConfig(rootDir);
  } catch (err) {
    configOk = false;
    configDetail = (err as Error).message;
  }
  checks.push({ name: 'lattice.config.json', ok: configOk, detail: configDetail });

  if (configOk) {
    const { db, repo } = openWorkspace(rootDir);
    try {
      const integrity = db.checkIntegrity();
      const stats = repo.getStats();
      checks.push({
        name: 'SQLite index integrity',
        ok: integrity.ok,
        detail: `${integrity.details} (${stats.totalFiles} files, ${stats.totalSymbols} symbols)`,
      });
    } finally {
      db.close();
    }
  }

  const allOk = checks.every((c) => c.ok);
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ok: allOk, checks }, null, 2)}\n`);
  } else {
    for (const c of checks) {
      process.stdout.write(`[${c.ok ? 'OK' : 'FAIL'}] ${c.name}: ${c.detail}\n`);
    }
  }
  return allOk ? 0 : 1;
}

function handleInit(rootDir: string, force: boolean): number {
  const cfgPath = resolveSafePath(rootDir, 'lattice.config.json', { mustExist: false });
  if (fs.existsSync(cfgPath) && !force) {
    process.stdout.write(`lattice.config.json already exists at ${cfgPath}\n`);
    return 0;
  }
  fs.writeFileSync(cfgPath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, 'utf8');
  process.stdout.write(`Created ${cfgPath}\n`);
  return 0;
}

function handleSearch(
  repo: LatticeRepository,
  parsed: ParsedCli,
  asJson: boolean,
): number {
  const query = parsed.positionals.join(' ').trim();
  if (!query) {
    process.stderr.write('Error: `search` requires a query.\n');
    return 2;
  }
  const rawLimit = Number(parsed.flags.limit ?? 15);
  const hits = hybridSearch(repo, query, { limit: Number.isFinite(rawLimit) ? rawLimit : 15 });
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ query, count: hits.length, hits }, null, 2)}\n`);
  } else {
    process.stdout.write(`Found ${hits.length} result(s) for "${query}":\n`);
    for (const h of hits) {
      process.stdout.write(
        `  [${h.score.toFixed(2)}] ${h.kind} ${h.qualifiedName} — ${h.filePath}:${h.startLine}-${h.endLine}\n`,
      );
    }
  }
  return 0;
}

function handleImpact(
  repo: LatticeRepository,
  config: LatticeConfig,
  parsed: ParsedCli,
  asJson: boolean,
): number {
  const target = parsed.positionals[0];
  if (!target) {
    process.stderr.write('Error: `impact` requires a file path or symbol target.\n');
    return 2;
  }
  const report = analyzeImpact(repo, target, { config });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      `Impact for "${target}": risk ${report.riskScore}/100 (${report.riskLevel.toUpperCase()})\n` +
        `  Direct dependents: ${report.directDependents.length}\n` +
        `  Transitive dependents: ${report.transitiveDependents.length}\n` +
        `  Affected tests: ${report.affectedTests.length}\n`,
    );
  }
  return 0;
}

function handlePath(repo: LatticeRepository, parsed: ParsedCli, asJson: boolean): number {
  const [from, to] = parsed.positionals;
  if (!from || !to) {
    process.stderr.write('Error: `path` requires <from> and <to> file paths.\n');
    return 2;
  }
  const graph = buildDependencyGraph(repo.getAllFiles(), repo.getAllEdges());
  const res = findShortestPath(graph, from, to);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else if (!res.found) {
    process.stdout.write(`No dependency path found from ${from} to ${to}.\n`);
  } else {
    process.stdout.write(`Shortest path (${res.hops} hops): ${res.nodes.join(' -> ')}\n`);
  }
  return 0;
}

function handleBundle(
  repo: LatticeRepository,
  targetRoot: string,
  parsed: ParsedCli,
  asJson: boolean,
): number {
  const query = parsed.positionals.join(' ').trim();
  if (!query) {
    process.stderr.write('Error: `bundle` requires a query.\n');
    return 2;
  }
  const rawTokens = Number(parsed.flags.tokens ?? 4000);
  const bundle = buildContextBundle(repo, targetRoot, query, {
    maxTokens: Number.isFinite(rawTokens) ? rawTokens : 4000,
  });
  process.stdout.write(`${asJson ? JSON.stringify(bundle, null, 2) : bundle.markdown}\n`);
  return 0;
}

function handleAudit(
  targetRoot: string,
  config: LatticeConfig,
  repo: LatticeRepository,
  parsed: ParsedCli,
  asJson: boolean,
): number {
  const rawFmt =
    typeof parsed.flags.format === 'string' ? parsed.flags.format : asJson ? 'json' : 'text';
  if (!['text', 'json', 'markdown', 'sarif'].includes(rawFmt)) {
    process.stderr.write(`Error: Unsupported --format "${rawFmt}".\n`);
    return 2;
  }
  const failOnRaw = typeof parsed.flags['fail-on'] === 'string' ? parsed.flags['fail-on'] : 'none';
  if (!['none', 'error', 'warning', 'info'].includes(failOnRaw)) {
    process.stderr.write(`Error: Unsupported --fail-on "${failOnRaw}".\n`);
    return 2;
  }
  const report = runAudit(targetRoot, config, repo);
  process.stdout.write(`${formatAuditReport(report, rawFmt as AuditOutputFormat)}\n`);
  return hasFailingDiagnostics(report, failOnRaw as 'none' | Severity) ? 1 : 0;
}

export async function runCli(argv: string[]): Promise<number> {
  let parsed: ParsedCli;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${(err as Error).message}\n`);
    return 2;
  }

  if (parsed.flags.version) {
    process.stdout.write(`lattice-mcp ${VERSION}\n`);
    return 0;
  }
  if (parsed.flags.help || !parsed.command) {
    process.stdout.write(HELP_TEXT.trimStart());
    return 0;
  }

  const rootArg = typeof parsed.flags.root === 'string' ? parsed.flags.root : process.cwd();
  const rootDir = path.resolve(rootArg);
  if (!fs.existsSync(rootDir)) {
    process.stderr.write(`Error: Root directory does not exist: ${rootDir}\n`);
    return 1;
  }

  const cmd = parsed.command;
  const asJson = Boolean(parsed.flags.json);
  if (cmd === 'init') return handleInit(rootDir, Boolean(parsed.flags.force));
  if (cmd === 'doctor') return runDoctor(rootDir, asJson);
  if (cmd === 'mcp') {
    await runMcpStdioServer(rootDir, { autoIndex: true });
    return 0;
  }

  const targetRoot =
    cmd === 'index' && parsed.positionals[0]
      ? path.resolve(rootDir, parsed.positionals[0])
      : rootDir;
  const { config, db, repo } = openWorkspace(targetRoot);
  const logger = new Logger('warn', false);

  try {
    if (cmd === 'index') {
      const stats = indexRepository(targetRoot, config, repo, {
        force: Boolean(parsed.flags.force),
        logger,
        parser: parseDocument,
      });
      const resolvedEdges = resolveRepositoryEdges(targetRoot, repo);
      const totals = repo.getStats();
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ ...stats, resolvedEdges, totals }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Indexed ${stats.indexed} file(s), skipped ${stats.skipped}, removed ${stats.removed} in ${stats.durationMs}ms (total: ${totals.totalFiles} files, ${totals.totalSymbols} symbols, ${resolvedEdges} edges updated).\n`,
        );
      }
      return stats.errors.length > 0 ? 1 : 0;
    }

    if (repo.getStats().totalFiles === 0) {
      indexRepository(targetRoot, config, repo, { parser: parseDocument });
      resolveRepositoryEdges(targetRoot, repo);
    }

    if (cmd === 'search') return handleSearch(repo, parsed, asJson);
    if (cmd === 'impact') return handleImpact(repo, config, parsed, asJson);
    if (cmd === 'path') return handlePath(repo, parsed, asJson);
    if (cmd === 'bundle') return handleBundle(repo, targetRoot, parsed, asJson);
    if (cmd === 'audit') return handleAudit(targetRoot, config, repo, parsed, asJson);
    if (cmd === 'serve') {
      const port = Number(parsed.flags.port ?? 4173);
      const host = typeof parsed.flags.host === 'string' ? parsed.flags.host : '127.0.0.1';
      const running = await startHttpServer(
        { rootDir: targetRoot, config, db, repo },
        { host, port: Number.isFinite(port) ? port : 4173 },
      );
      process.stdout.write(`LatticeMCP Dashboard listening at ${running.url}\n`);
      await new Promise<void>((resolve) => {
        const stop = async () => {
          await running.close();
          resolve();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return 0;
    }

    process.stderr.write(`Error: Unknown command "${cmd}". Run \`lattice --help\`.\n`);
    return 2;
  } finally {
    db.close();
  }
}

const isEntrypoint =
  process.argv[1] &&
  (process.argv[1].endsWith('cli.js') || process.argv[1].endsWith('cli.ts'));

if (isEntrypoint) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
