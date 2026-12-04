import fs from 'node:fs';
import { resolveSafePath } from '../core/security.js';
import { estimateTokens } from '../core/tokens.js';
import type { ContextBundle, ContextBundleItem } from '../core/types.js';
import type { LatticeRepository } from '../storage/repository.js';
import { buildDependencyGraph, type DependencyGraph } from './graph-engine.js';
import { hybridSearch } from './search.js';

export interface ContextBundleOptions {
  maxTokens?: number;
  limit?: number;
  graph?: DependencyGraph;
}

function readLineWindow(
  rootDir: string,
  relPath: string,
  startLine: number,
  endLine: number,
  maxLines = 80,
): string {
  try {
    const abs = resolveSafePath(rootDir, relPath, { mustExist: true });
    const text = fs.readFileSync(abs, 'utf8');
    const lines = text.split(/\r?\n/);
    const start = Math.max(0, startLine - 1);
    const cappedEnd = Math.min(lines.length, start + maxLines, Math.max(start + 1, endLine));
    const slice = lines.slice(start, cappedEnd);
    return slice.map((l, idx) => `${start + idx + 1}: ${l}`).join('\n');
  } catch {
    return '';
  }
}

/**
 * Builds a strictly token-budgeted context bundle combining seed hybrid search hits
 * and 1-hop architectural neighbors.
 */
export function buildContextBundle(
  repo: LatticeRepository,
  rootDir: string,
  query: string,
  options: ContextBundleOptions = {},
): ContextBundle {
  const rawMax = options.maxTokens ?? 4000;
  // Clamp safely: if user passes <= 0 or tiny positive, never return > maxTokens (and clamp upper to 100k)
  const budgetTokens = Number.isFinite(rawMax)
    ? Math.max(0, Math.min(100_000, Math.floor(rawMax)))
    : 4000;

  if (budgetTokens === 0 || !query.trim()) {
    return {
      query,
      budgetTokens,
      usedTokens: 0,
      omittedCount: 0,
      includedItems: [],
      markdown: `# Lattice Context Bundle\n\nQuery: \`${query}\`\nBudget: ${budgetTokens} tokens\n\n_No items fit within budget._\n`,
    };
  }

  const graph =
    options.graph ?? buildDependencyGraph(repo.getAllFiles(), repo.getAllEdges());
  const seeds = hybridSearch(repo, query, { limit: options.limit ?? 10, graph });

  interface Candidate {
    key: string;
    filePath: string;
    symbolName: string;
    kind: ContextBundleItem['kind'];
    startLine: number;
    endLine: number;
    reason: string;
    relevance: number;
  }

  const candidateMap = new Map<string, Candidate>();
  const seedFiles = new Set<string>();

  for (const hit of seeds) {
    seedFiles.add(hit.filePath);
    const key = `${hit.filePath}:${hit.startLine}:${hit.endLine}`;
    if (!candidateMap.has(key)) {
      candidateMap.set(key, {
        key,
        filePath: hit.filePath,
        symbolName: hit.qualifiedName,
        kind: hit.kind,
        startLine: hit.startLine,
        endLine: hit.endLine,
        reason: 'direct search match',
        relevance: hit.score,
      });
    }
  }

  // Expand 1-hop imported dependencies and direct dependents of top seed files
  for (const sf of [...seedFiles].slice(0, 4)) {
    const outDeps = [...(graph.outAdj.get(sf) ?? [])].slice(0, 4);
    for (const depFile of outDeps) {
      const syms = repo.getSymbolsByFile(depFile).filter((s) => s.exported).slice(0, 3);
      for (const s of syms) {
        const key = `${s.filePath}:${s.startLine}:${s.endLine}`;
        if (!candidateMap.has(key)) {
          candidateMap.set(key, {
            key,
            filePath: s.filePath,
            symbolName: s.qualifiedName,
            kind: s.kind,
            startLine: s.startLine,
            endLine: s.endLine,
            reason: `1-hop dependency of ${sf}`,
            relevance: 1.2 + (graph.nodeInfo.get(depFile)?.pageRank ?? 0) * 0.5,
          });
        }
      }
    }

    const inDeps = [...(graph.inAdj.get(sf) ?? [])].slice(0, 3);
    for (const callerFile of inDeps) {
      const syms = repo.getSymbolsByFile(callerFile).slice(0, 2);
      for (const s of syms) {
        const key = `${s.filePath}:${s.startLine}:${s.endLine}`;
        if (!candidateMap.has(key)) {
          candidateMap.set(key, {
            key,
            filePath: s.filePath,
            symbolName: s.qualifiedName,
            kind: s.kind,
            startLine: s.startLine,
            endLine: s.endLine,
            reason: `1-hop dependent calling ${sf}`,
            relevance: 1.0,
          });
        }
      }
    }
  }

  const ordered = [...candidateMap.values()].sort(
    (a, b) => b.relevance - a.relevance || a.filePath.localeCompare(b.filePath),
  );

  const includedItems: ContextBundleItem[] = [];
  let usedTokens = 0;
  let omittedCount = 0;

  for (const cand of ordered) {
    const content = readLineWindow(rootDir, cand.filePath, cand.startLine, cand.endLine);
    if (!content) {
      omittedCount++;
      continue;
    }
    const header = `## ${cand.symbolName} (${cand.filePath}:${cand.startLine}-${cand.endLine}) — ${cand.reason}\n`;
    const itemTokens = estimateTokens(header + content);

    if (usedTokens + itemTokens > budgetTokens) {
      omittedCount++;
      continue;
    }

    usedTokens += itemTokens;
    includedItems.push({
      filePath: cand.filePath,
      symbolName: cand.symbolName,
      kind: cand.kind,
      startLine: cand.startLine,
      endLine: cand.endLine,
      tokens: itemTokens,
      reason: cand.reason,
      relevance: Number(cand.relevance.toFixed(3)),
      content,
    });
  }

  const mdLines: string[] = [
    `# Lattice Context Bundle`,
    `- **Query**: \`${query}\``,
    `- **Token Usage**: ${usedTokens} / ${budgetTokens}`,
    `- **Included**: ${includedItems.length} | **Omitted**: ${omittedCount}`,
    '',
  ];

  for (const item of includedItems) {
    mdLines.push(
      `## ${item.symbolName} (\`${item.filePath}:${item.startLine}-${item.endLine}\`)`,
      `> Reason: ${item.reason} | Relevance: ${item.relevance} | Tokens: ~${item.tokens}`,
      '```',
      item.content,
      '```',
      '',
    );
  }

  return {
    query,
    budgetTokens,
    usedTokens,
    omittedCount,
    includedItems,
    markdown: mdLines.join('\n'),
  };
}
