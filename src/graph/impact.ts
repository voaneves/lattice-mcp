import type { ImpactDependent, ImpactReport, LatticeConfig, RiskLevel } from '../core/types.js';
import type { LatticeRepository } from '../storage/repository.js';
import { buildDependencyGraph, type DependencyGraph } from './graph-engine.js';

function isTestPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.includes('.test.') ||
    lower.includes('.spec.') ||
    lower.startsWith('tests/') ||
    lower.includes('/tests/') ||
    lower.includes('__tests__/') ||
    lower.endsWith('_test.py') ||
    lower.startsWith('test_')
  );
}

function isEntrypointPath(filePath: string, config?: LatticeConfig): boolean {
  if (config?.guardrails.entrypoints.includes(filePath)) {
    return true;
  }
  const lower = filePath.toLowerCase();
  return (
    lower === 'src/index.ts' ||
    lower === 'src/cli.ts' ||
    lower === 'index.ts' ||
    lower === 'main.py' ||
    lower === 'app.py'
  );
}

/**
 * Computes transitive reverse-dependency blast radius for a file path or symbol name.
 */
export function analyzeImpact(
  repo: LatticeRepository,
  target: string,
  options: { maxDepth?: number; config?: LatticeConfig; graph?: DependencyGraph } = {},
): ImpactReport {
  const maxDepth = Math.max(1, Math.min(20, options.maxDepth ?? 8));
  const files = repo.getAllFiles();
  const edges = repo.getAllEdges();
  const graph = options.graph ?? buildDependencyGraph(files, edges);

  const resolvedFiles: string[] = [];
  if (graph.nodeInfo.has(target)) {
    resolvedFiles.push(target);
  } else {
    const syms = repo.findSymbolsByName(target);
    const seen = new Set<string>();
    for (const s of syms) {
      if (!seen.has(s.filePath)) {
        seen.add(s.filePath);
        resolvedFiles.push(s.filePath);
      }
    }
  }

  if (resolvedFiles.length === 0) {
    return {
      target,
      resolvedFiles: [],
      directDependents: [],
      transitiveDependents: [],
      affectedTests: [],
      affectedEntrypoints: [],
      affectedSymbols: [],
      riskScore: 0,
      riskLevel: 'low',
    };
  }

  const visited = new Map<string, number>();
  const queue: Array<{ file: string; hop: number }> = [];
  for (const seed of resolvedFiles) {
    visited.set(seed, 0);
    queue.push({ file: seed, hop: 0 });
  }

  let head = 0;
  const directDependents: ImpactDependent[] = [];
  const transitiveDependents: ImpactDependent[] = [];

  while (head < queue.length) {
    const { file, hop } = queue[head++]!;
    if (hop >= maxDepth) continue;

    const callers = [...(graph.inAdj.get(file) ?? [])].sort();
    for (const caller of callers) {
      if (visited.has(caller)) continue;
      const nextHop = hop + 1;
      visited.set(caller, nextHop);
      queue.push({ file: caller, hop: nextHop });

      const dep: ImpactDependent = {
        filePath: caller,
        hop: nextHop,
        reason: nextHop === 1 ? `imports ${file}` : `transitively depends via ${file}`,
        isTest: isTestPath(caller),
        isEntrypoint: isEntrypointPath(caller, options.config),
      };

      if (nextHop === 1) {
        directDependents.push(dep);
      } else {
        transitiveDependents.push(dep);
      }
    }
  }

  const allDeps = [...directDependents, ...transitiveDependents];
  const affectedTests = allDeps.filter((d) => d.isTest).map((d) => d.filePath);
  const affectedEntrypoints = allDeps.filter((d) => d.isEntrypoint).map((d) => d.filePath);

  // Also include seed entrypoints if target itself is an entrypoint
  for (const rf of resolvedFiles) {
    if (isEntrypointPath(rf, options.config) && !affectedEntrypoints.includes(rf)) {
      affectedEntrypoints.push(rf);
    }
  }

  const affectedSymbols: ImpactReport['affectedSymbols'] = [];
  for (const rf of resolvedFiles) {
    for (const s of repo.getSymbolsByFile(rf)) {
      if (s.exported) {
        affectedSymbols.push({
          filePath: s.filePath,
          name: s.qualifiedName,
          kind: s.kind,
          line: s.startLine,
        });
      }
    }
  }

  // Deterministic bounded risk score [0, 100]
  let maxPr = 0;
  for (const rf of resolvedFiles) {
    maxPr = Math.max(maxPr, graph.nodeInfo.get(rf)?.pageRank ?? 0);
  }
  const rawScore =
    directDependents.length * 10 +
    transitiveDependents.length * 4 +
    affectedEntrypoints.length * 15 +
    Math.round(maxPr * 25);
  const riskScore = Math.min(100, rawScore);
  const riskLevel: RiskLevel =
    riskScore >= 75 ? 'critical' : riskScore >= 50 ? 'high' : riskScore >= 25 ? 'medium' : 'low';

  return {
    target,
    resolvedFiles,
    directDependents,
    transitiveDependents,
    affectedTests,
    affectedEntrypoints,
    affectedSymbols: affectedSymbols.slice(0, 50),
    riskScore,
    riskLevel,
  };
}
