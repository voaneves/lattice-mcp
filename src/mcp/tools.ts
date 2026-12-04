import fs from 'node:fs';
import { resolveSafePath } from '../core/security.js';
import type { LatticeConfig, SymbolKind } from '../core/types.js';
import { buildContextBundle } from '../graph/bundle.js';
import { buildDependencyGraph, findShortestPath } from '../graph/graph-engine.js';
import { analyzeImpact } from '../graph/impact.js';
import { resolveRepositoryEdges } from '../graph/resolver.js';
import { hybridSearch } from '../graph/search.js';
import { formatAuditReport, type AuditOutputFormat } from '../guardrails/formatters.js';
import { classifyLayer } from '../guardrails/rules/layers-rule.js';
import { runAudit } from '../guardrails/runner.js';
import { indexRepository } from '../indexer/indexer.js';
import { parseDocument } from '../parsers/registry.js';
import type { LatticeDatabase } from '../storage/database.js';
import type { LatticeRepository } from '../storage/repository.js';
import type { ToolJsonSchema } from './validator.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolJsonSchema;
  handler: (args: Record<string, unknown>, ctx: McpToolContext) => unknown;
}

export interface McpToolContext {
  rootDir: string;
  config: LatticeConfig;
  db: LatticeDatabase;
  repo: LatticeRepository;
}

const SYMBOL_KINDS = [
  'function',
  'method',
  'class',
  'interface',
  'type',
  'enum',
  'variable',
  'module',
  'section',
  'property',
] as const;

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'lattice_status',
    description: 'Returns repository index statistics, SQLite integrity status, and latest audit summary.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    handler: (_args, ctx) => {
      const stats = ctx.repo.getStats();
      const integrity = ctx.db.checkIntegrity();
      const latestAudit = ctx.repo.getLatestAuditSnapshot();
      return {
        rootDir: ctx.rootDir,
        integrity,
        stats,
        latestAudit: latestAudit
          ? {
              generatedAt: latestAudit.generatedAt,
              healthScore: latestAudit.healthScore,
              grade: latestAudit.grade,
              summary: latestAudit.summary,
            }
          : null,
      };
    },
  },
  {
    name: 'lattice_reindex',
    description: 'Runs incremental (or forced full) AST + dependency graph indexing over the repository.',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: 'Force re-parsing all files ignoring SHA-256 cache.', default: false },
      },
      additionalProperties: false,
    },
    handler: (args, ctx) => {
      const force = Boolean(args.force);
      const stats = indexRepository(ctx.rootDir, ctx.config, ctx.repo, {
        force,
        parser: parseDocument,
      });
      const resolvedEdges = resolveRepositoryEdges(ctx.rootDir, ctx.repo);
      return {
        ...stats,
        resolvedEdges,
        totals: ctx.repo.getStats(),
      };
    },
  },
  {
    name: 'lattice_search',
    description: 'Hybrid structural code & docs search (FTS5 BM25 + exact/prefix + PageRank centrality).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (symbol name, concept, or keywords).', minLength: 1, maxLength: 512 },
        limit: { type: 'integer', description: 'Maximum hits to return (1-50).', minimum: 1, maximum: 50, default: 15 },
        kind: { type: 'string', description: 'Optional symbol kind filter.', enum: SYMBOL_KINDS },
        exportedOnly: { type: 'boolean', description: 'Return only exported symbols.', default: false },
      },
      required: ['query'],
      additionalProperties: false,
    },
    handler: (args, ctx) => {
      const hits = hybridSearch(ctx.repo, String(args.query), {
        limit: Number(args.limit ?? 15),
        kind: args.kind as SymbolKind | undefined,
        exportedOnly: Boolean(args.exportedOnly),
      });
      return { count: hits.length, hits };
    },
  },
  {
    name: 'lattice_symbol',
    description: 'Inspects exact definition, source body, callers and callees for a symbol.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Symbol name or qualified name (e.g. Class.method).', minLength: 1, maxLength: 200 },
        filePath: { type: 'string', description: 'Optional repository-relative file path to disambiguate.', maxLength: 260 },
      },
      required: ['name'],
      additionalProperties: false,
    },
    handler: (args, ctx) => {
      const name = String(args.name);
      const filePath = args.filePath ? String(args.filePath) : undefined;
      let matches = ctx.repo.findSymbolsByName(name);
      if (filePath) {
        resolveSafePath(ctx.rootDir, filePath, { mustExist: false });
        matches = matches.filter((m) => m.filePath === filePath);
      }
      const allEdges = ctx.repo.getAllEdges();
      const detailed = matches.slice(0, 10).map((sym) => {
        let excerpt = '';
        try {
          const abs = resolveSafePath(ctx.rootDir, sym.filePath, { mustExist: true });
          const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
          excerpt = lines
            .slice(Math.max(0, sym.startLine - 1), Math.min(lines.length, sym.startLine + 79, sym.endLine))
            .map((l, i) => `${sym.startLine + i}: ${l}`)
            .join('\n');
        } catch {
          excerpt = '';
        }
        const callers = allEdges
          .filter((e) => e.kind === 'calls' && (e.targetSymbol === sym.name || e.targetSymbol === sym.qualifiedName))
          .slice(0, 20)
          .map((e) => ({ file: e.sourceFile, symbol: e.sourceSymbol, line: e.line }));
        const callees = allEdges
          .filter((e) => e.kind === 'calls' && e.sourceFile === sym.filePath && e.sourceSymbol === sym.qualifiedName)
          .slice(0, 20)
          .map((e) => ({ symbol: e.targetSymbol, line: e.line }));
        return { symbol: sym, excerpt, callers, callees };
      });
      return { count: detailed.length, matches: detailed };
    },
  },
  {
    name: 'lattice_impact',
    description: 'Computes transitive blast radius, affected tests, entrypoints, and risk score for a file or symbol.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Repository-relative file path or symbol name.', minLength: 1, maxLength: 260 },
        maxDepth: { type: 'integer', description: 'Max BFS traversal depth (1-20).', minimum: 1, maximum: 20, default: 8 },
      },
      required: ['target'],
      additionalProperties: false,
    },
    handler: (args, ctx) => {
      const target = String(args.target);
      const maxDepth = Number(args.maxDepth ?? 8);
      return analyzeImpact(ctx.repo, target, { maxDepth, config: ctx.config });
    },
  },
  {
    name: 'lattice_path',
    description: 'Finds the shortest directed dependency chain between two indexed repository files.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Source file path.', minLength: 1, maxLength: 260 },
        to: { type: 'string', description: 'Target file path.', minLength: 1, maxLength: 260 },
        maxDepth: { type: 'integer', description: 'Max hops (1-30).', minimum: 1, maximum: 30, default: 20 },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    handler: (args, ctx) => {
      const graph = buildDependencyGraph(ctx.repo.getAllFiles(), ctx.repo.getAllEdges());
      return findShortestPath(graph, String(args.from), String(args.to), Number(args.maxDepth ?? 20));
    },
  },
  {
    name: 'lattice_context_bundle',
    description: 'Assembles a token-budgeted context bundle combining top search matches and 1-hop graph neighbors.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Task or symbol query to build context for.', minLength: 1, maxLength: 512 },
        maxTokens: { type: 'integer', description: 'Strict token budget (200-100000).', minimum: 200, maximum: 100000, default: 4000 },
        limit: { type: 'integer', description: 'Seed search limit (1-30).', minimum: 1, maximum: 30, default: 10 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    handler: (args, ctx) => {
      return buildContextBundle(ctx.repo, ctx.rootDir, String(args.query), {
        maxTokens: Number(args.maxTokens ?? 4000),
        limit: Number(args.limit ?? 10),
      });
    },
  },
  {
    name: 'lattice_audit',
    description: 'Runs deterministic architecture, complexity, dead-code, security, and docs-drift guardrails.',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', description: 'Output format.', enum: ['json', 'markdown', 'sarif', 'text'], default: 'json' },
      },
      additionalProperties: false,
    },
    handler: (args, ctx) => {
      const report = runAudit(ctx.rootDir, ctx.config, ctx.repo);
      const format = (args.format as AuditOutputFormat | undefined) ?? 'json';
      if (format === 'json') {
        return report;
      }
      return {
        healthScore: report.healthScore,
        grade: report.grade,
        summary: report.summary,
        formatted: formatAuditReport(report, format),
      };
    },
  },
  {
    name: 'lattice_file_outline',
    description: 'Lists structural symbols, line ranges, imports, and complexity for a single repository file.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository-relative file path.', minLength: 1, maxLength: 260 },
      },
      required: ['path'],
      additionalProperties: false,
    },
    handler: (args, ctx) => {
      const relPath = String(args.path);
      // Enforce strict path-jail check before reading or querying
      resolveSafePath(ctx.rootDir, relPath, { mustExist: false });
      const file = ctx.repo.getFileByPath(relPath);
      if (!file) {
        throw new Error(`Indexed file not found: ${relPath}`);
      }
      const symbols = ctx.repo.getSymbolsByFile(relPath);
      const edges = ctx.repo.getEdgesFromFile(relPath);
      return { file, symbols, outgoingEdges: edges };
    },
  },
  {
    name: 'lattice_architecture_map',
    description: 'Returns high-level architectural map: top PageRank hubs, cycles, layers, and coupling metrics.',
    inputSchema: {
      type: 'object',
      properties: {
        topN: { type: 'integer', description: 'Number of top PageRank hubs to list.', minimum: 1, maximum: 50, default: 15 },
      },
      additionalProperties: false,
    },
    handler: (args, ctx) => {
      const topN = Number(args.topN ?? 15);
      const graph = buildDependencyGraph(ctx.repo.getAllFiles(), ctx.repo.getAllEdges());
      const nodes = [...graph.nodeInfo.values()]
        .map((n) => ({
          ...n,
          layer: classifyLayer(n.path, ctx.config),
          inCycle: graph.cycleNodeSet.has(n.path),
        }))
        .sort((a, b) => b.pageRank - a.pageRank || b.fanIn - a.fanIn);

      return {
        totalNodes: nodes.length,
        totalInternalEdges: graph.rawEdges.length,
        cycles: graph.cycles,
        topHubs: nodes.slice(0, topN),
      };
    },
  },
];
