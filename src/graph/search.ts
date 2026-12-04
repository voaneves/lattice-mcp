import type { SearchHit, SymbolKind } from '../core/types.js';
import type { LatticeRepository } from '../storage/repository.js';
import { buildDependencyGraph, type DependencyGraph } from './graph-engine.js';

export interface SearchOptions {
  limit?: number;
  kind?: SymbolKind;
  exportedOnly?: boolean;
  graph?: DependencyGraph;
}

export function hybridSearch(
  repo: LatticeRepository,
  query: string,
  options: SearchOptions = {},
): SearchHit[] {
  const limit = Math.max(1, Math.min(100, options.limit ?? 15));
  const trimmed = query.trim();
  if (!trimmed) {
    return [];
  }

  const graph =
    options.graph ?? buildDependencyGraph(repo.getAllFiles(), repo.getAllEdges());

  const ftsSymbols = repo.searchFtsSymbols(trimmed, limit * 3);
  const queryLower = trimmed.toLowerCase();
  const hits: SearchHit[] = [];

  for (const row of ftsSymbols) {
    const s = row.symbol;
    if (options.kind && s.kind !== options.kind) continue;
    if (options.exportedOnly && !s.exported) continue;

    // SQLite FTS5 bm25() returns negative numbers (more negative = better match)
    const bm25 = Number((1 / (1 + Math.exp(row.bm25Rank))).toFixed(4)) * 2.5;
    const nameLower = s.name.toLowerCase();
    const qNameLower = s.qualifiedName.toLowerCase();

    const exactBoost = nameLower === queryLower || qNameLower === queryLower ? 3.0 : 0;
    const prefixBoost =
      exactBoost === 0 && (nameLower.startsWith(queryLower) || nameLower.includes(queryLower))
        ? 1.5
        : 0;
    const pr = graph.nodeInfo.get(s.filePath)?.pageRank ?? 0;
    const pageRankBoost = Number((0.8 * pr).toFixed(4));
    const exportBoost = s.exported ? 0.4 : 0;

    const totalScore = Number(
      (bm25 + exactBoost + prefixBoost + pageRankBoost + exportBoost).toFixed(4),
    );

    hits.push({
      type: 'symbol',
      symbolId: s.id,
      filePath: s.filePath,
      name: s.name,
      qualifiedName: s.qualifiedName,
      kind: s.kind,
      exported: s.exported,
      startLine: s.startLine,
      endLine: s.endLine,
      signature: s.signature,
      doc: s.doc,
      score: totalScore,
      scoreBreakdown: {
        bm25: Number(bm25.toFixed(4)),
        exactBoost,
        prefixBoost,
        pageRankBoost,
        exportBoost,
      },
    });
  }

  // Fallback / augment with chunk search if symbol hits are scarce and no kind/exported filter prevents it
  if (!options.kind && !options.exportedOnly && hits.length < limit) {
    const ftsChunks = repo.searchFtsChunks(trimmed, limit);
    const seenFiles = new Set(hits.map((h) => `${h.filePath}:${h.startLine}`));
    for (const chRow of ftsChunks) {
      const c = chRow.chunk;
      const key = `${c.filePath}:${c.startLine}`;
      if (seenFiles.has(key)) continue;
      const bm25 = Number((1 / (1 + Math.exp(chRow.bm25Rank))).toFixed(4)) * 1.5;
      const pr = graph.nodeInfo.get(c.filePath)?.pageRank ?? 0;
      const pageRankBoost = Number((0.5 * pr).toFixed(4));
      hits.push({
        type: 'chunk',
        filePath: c.filePath,
        name: `${c.filePath}:${c.startLine}-${c.endLine}`,
        qualifiedName: `${c.filePath}:${c.startLine}-${c.endLine}`,
        kind: 'chunk',
        exported: false,
        startLine: c.startLine,
        endLine: c.endLine,
        signature: `lines ${c.startLine}-${c.endLine}`,
        doc: '',
        score: Number((bm25 + pageRankBoost).toFixed(4)),
        scoreBreakdown: {
          bm25: Number(bm25.toFixed(4)),
          exactBoost: 0,
          prefixBoost: 0,
          pageRankBoost,
          exportBoost: 0,
        },
        snippet: c.content.slice(0, 400),
      });
    }
  }

  hits.sort((a, b) => b.score - a.score || a.filePath.localeCompare(b.filePath));
  return hits.slice(0, limit);
}
