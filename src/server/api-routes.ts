import fs from 'node:fs';
import { resolveSafePath } from '../core/security.js';
import type { LatticeConfig, SymbolKind } from '../core/types.js';
import { buildContextBundle } from '../graph/bundle.js';
import { buildDependencyGraph, findShortestPath } from '../graph/graph-engine.js';
import { analyzeImpact } from '../graph/impact.js';
import { resolveRepositoryEdges } from '../graph/resolver.js';
import { hybridSearch } from '../graph/search.js';
import { formatAuditReport } from '../guardrails/formatters.js';
import { classifyLayer } from '../guardrails/rules/layers-rule.js';
import { runAudit } from '../guardrails/runner.js';
import { indexRepository } from '../indexer/indexer.js';
import { parseDocument } from '../parsers/registry.js';
import type { LatticeDatabase } from '../storage/database.js';
import type { LatticeRepository } from '../storage/repository.js';

export interface ApiContext {
  rootDir: string;
  config: LatticeConfig;
  db: LatticeDatabase;
  repo: LatticeRepository;
}

export interface ApiResult {
  status: number;
  contentType?: string;
  body: unknown;
}

function getOverview(ctx: ApiContext): ApiResult {
  const stats = ctx.repo.getStats();
  const files = ctx.repo.getAllFiles();
  const edges = ctx.repo.getAllEdges();
  const graph = buildDependencyGraph(files, edges);
  const audit = ctx.repo.getLatestAuditSnapshot() ?? runAudit(ctx.rootDir, ctx.config, ctx.repo);

  const topHubs = [...graph.nodeInfo.values()]
    .map((n) => ({
      ...n,
      layer: classifyLayer(n.path, ctx.config) ?? 'unassigned',
      inCycle: graph.cycleNodeSet.has(n.path),
    }))
    .sort((a, b) => b.pageRank - a.pageRank || b.fanIn - a.fanIn)
    .slice(0, 15);

  const topComplex = ctx.repo
    .getAllSymbols()
    .filter((s) => s.complexity > 1)
    .sort((a, b) => b.complexity - a.complexity)
    .slice(0, 12);

  return {
    status: 200,
    body: {
      rootDir: ctx.rootDir,
      stats,
      integrity: ctx.db.checkIntegrity(),
      auditSummary: {
        generatedAt: audit.generatedAt,
        healthScore: audit.healthScore,
        grade: audit.grade,
        summary: audit.summary,
      },
      cycles: graph.cycles,
      topHubs,
      topComplex,
    },
  };
}

function getGraph(ctx: ApiContext): ApiResult {
  const graph = buildDependencyGraph(ctx.repo.getAllFiles(), ctx.repo.getAllEdges());
  const nodes = [...graph.nodeInfo.values()].map((n) => ({
    id: n.path,
    label: n.path.split('/').pop() ?? n.path,
    path: n.path,
    language: n.language,
    lineCount: n.lineCount,
    fanIn: n.fanIn,
    fanOut: n.fanOut,
    pageRank: n.pageRank,
    layer: classifyLayer(n.path, ctx.config) ?? 'default',
    inCycle: graph.cycleNodeSet.has(n.path),
  }));

  const uniqueEdges = new Map<
    string,
    { source: string; target: string; kind: string; inCycle: boolean }
  >();
  for (const e of graph.rawEdges) {
    if (!e.targetFile) continue;
    const key = `${e.sourceFile}->${e.targetFile}`;
    if (!uniqueEdges.has(key)) {
      uniqueEdges.set(key, {
        source: e.sourceFile,
        target: e.targetFile,
        kind: e.kind,
        inCycle: graph.cycleNodeSet.has(e.sourceFile) && graph.cycleNodeSet.has(e.targetFile),
      });
    }
  }

  return {
    status: 200,
    body: { nodes, edges: [...uniqueEdges.values()], cycles: graph.cycles },
  };
}

function getSearch(searchParams: URLSearchParams, ctx: ApiContext): ApiResult {
  const q = searchParams.get('q') ?? '';
  const limit = Number(searchParams.get('limit') ?? 20);
  const kind = searchParams.get('kind') || undefined;
  const exportedOnly = searchParams.get('exportedOnly') === 'true';
  const hits = hybridSearch(ctx.repo, q, {
    limit: Number.isFinite(limit) ? limit : 20,
    kind: kind as SymbolKind | undefined,
    exportedOnly,
  });
  return { status: 200, body: { query: q, count: hits.length, hits } };
}

function getImpact(searchParams: URLSearchParams, ctx: ApiContext): ApiResult {
  const target = searchParams.get('target') ?? '';
  if (!target) {
    return { status: 400, body: { error: 'Missing required query parameter "target".' } };
  }
  const maxDepth = Number(searchParams.get('maxDepth') ?? 8);
  const report = analyzeImpact(ctx.repo, target, {
    maxDepth: Number.isFinite(maxDepth) ? maxDepth : 8,
    config: ctx.config,
  });
  return { status: 200, body: report };
}

function getPath(searchParams: URLSearchParams, ctx: ApiContext): ApiResult {
  const from = searchParams.get('from') ?? '';
  const to = searchParams.get('to') ?? '';
  if (!from || !to) {
    return { status: 400, body: { error: 'Parameters "from" and "to" are required.' } };
  }
  const graph = buildDependencyGraph(ctx.repo.getAllFiles(), ctx.repo.getAllEdges());
  return { status: 200, body: findShortestPath(graph, from, to) };
}

function getAudit(searchParams: URLSearchParams, ctx: ApiContext): ApiResult {
  const refresh = searchParams.get('refresh') === 'true';
  const format = searchParams.get('format') ?? 'json';
  const report = refresh
    ? runAudit(ctx.rootDir, ctx.config, ctx.repo)
    : (ctx.repo.getLatestAuditSnapshot() ?? runAudit(ctx.rootDir, ctx.config, ctx.repo));

  if (format === 'sarif') {
    return {
      status: 200,
      contentType: 'application/sarif+json; charset=utf-8',
      body: formatAuditReport(report, 'sarif'),
    };
  }
  if (format === 'markdown') {
    return {
      status: 200,
      contentType: 'text/markdown; charset=utf-8',
      body: formatAuditReport(report, 'markdown'),
    };
  }
  return { status: 200, body: report };
}

function postBundle(bodyObj: Record<string, unknown> | null, ctx: ApiContext): ApiResult {
  const query = typeof bodyObj?.query === 'string' ? bodyObj.query : '';
  const maxTokens = typeof bodyObj?.maxTokens === 'number' ? bodyObj.maxTokens : 4000;
  if (!query.trim()) {
    return { status: 400, body: { error: 'Field "query" must be a non-empty string.' } };
  }
  return { status: 200, body: buildContextBundle(ctx.repo, ctx.rootDir, query, { maxTokens }) };
}

function postReindex(bodyObj: Record<string, unknown> | null, ctx: ApiContext): ApiResult {
  const stats = indexRepository(ctx.rootDir, ctx.config, ctx.repo, {
    force: Boolean(bodyObj?.force),
    parser: parseDocument,
  });
  const resolvedEdges = resolveRepositoryEdges(ctx.rootDir, ctx.repo);
  const audit = runAudit(ctx.rootDir, ctx.config, ctx.repo);
  return {
    status: 200,
    body: { stats, resolvedEdges, auditSummary: audit.summary, healthScore: audit.healthScore },
  };
}

function getFile(searchParams: URLSearchParams, ctx: ApiContext): ApiResult {
  const relPath = searchParams.get('path') ?? '';
  if (!relPath) {
    return { status: 400, body: { error: 'Missing required query parameter "path".' } };
  }
  try {
    const abs = resolveSafePath(ctx.rootDir, relPath, { mustExist: true });
    const st = fs.statSync(abs);
    if (st.isDirectory()) return { status: 400, body: { error: 'Path points to a directory.' } };
    if (st.size > ctx.config.maxFileSizeBytes) {
      return { status: 413, body: { error: 'File exceeds maximum readable size.' } };
    }
    const content = fs.readFileSync(abs, 'utf8');
    return {
      status: 200,
      body: {
        path: relPath,
        content,
        symbols: ctx.repo.getSymbolsByFile(relPath),
        edges: ctx.repo.getEdgesFromFile(relPath),
      },
    };
  } catch (err) {
    const msg = (err as Error).message;
    const code = msg.includes('escapes') || msg.includes('UNC') || msg.includes('null') ? 403 : 404;
    return { status: code, body: { error: msg } };
  }
}

type RouteHandler = (
  searchParams: URLSearchParams,
  bodyObj: Record<string, unknown> | null,
  ctx: ApiContext,
) => ApiResult;

const ROUTES: Record<string, RouteHandler> = {
  'GET /api/overview': (_sp, _b, ctx) => getOverview(ctx),
  'GET /api/graph': (_sp, _b, ctx) => getGraph(ctx),
  'GET /api/search': (sp, _b, ctx) => getSearch(sp, ctx),
  'GET /api/symbol': (sp, _b, ctx) => {
    const name = sp.get('name') ?? '';
    const matches = name ? ctx.repo.findSymbolsByName(name) : [];
    return { status: 200, body: { count: matches.length, matches } };
  },
  'GET /api/impact': (sp, _b, ctx) => getImpact(sp, ctx),
  'GET /api/path': (sp, _b, ctx) => getPath(sp, ctx),
  'GET /api/audit': (sp, _b, ctx) => getAudit(sp, ctx),
  'POST /api/bundle': (_sp, b, ctx) => postBundle(b, ctx),
  'POST /api/reindex': (_sp, b, ctx) => postReindex(b, ctx),
  'GET /api/file': (sp, _b, ctx) => getFile(sp, ctx),
};

export function handleApiRequest(
  method: string,
  pathname: string,
  searchParams: URLSearchParams,
  bodyObj: Record<string, unknown> | null,
  ctx: ApiContext,
): ApiResult {
  const handler = ROUTES[`${method} ${pathname}`];
  if (handler) {
    return handler(searchParams, bodyObj, ctx);
  }
  if (pathname.startsWith('/api/')) {
    return { status: 405, body: { error: `Unsupported route or method: ${method} ${pathname}` } };
  }
  return { status: 404, body: { error: 'Not found' } };
}
