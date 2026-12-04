import { matchGlob } from '../../core/security.js';
import type { Diagnostic, LatticeConfig } from '../../core/types.js';
import type { DependencyGraph } from '../../graph/graph-engine.js';

export function classifyLayer(filePath: string, config: LatticeConfig): string | null {
  for (const layer of config.layers) {
    if (layer.patterns.some((pat) => matchGlob(pat, filePath))) {
      return layer.name;
    }
  }
  return null;
}

export function checkLayersRule(graph: DependencyGraph, config: LatticeConfig): Diagnostic[] {
  if (config.layers.length === 0) {
    return [];
  }
  const layerMap = new Map(config.layers.map((l) => [l.name, new Set(l.allowedDependencies)]));
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();

  for (const edge of graph.rawEdges) {
    if (!edge.targetFile) continue;
    const srcLayer = classifyLayer(edge.sourceFile, config);
    const dstLayer = classifyLayer(edge.targetFile, config);
    if (!srcLayer || !dstLayer || srcLayer === dstLayer) {
      continue;
    }
    const allowed = layerMap.get(srcLayer);
    if (allowed && !allowed.has(dstLayer)) {
      const key = `${edge.sourceFile}:${edge.targetFile}:${edge.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      diagnostics.push({
        ruleId: 'lattice/layer-boundary',
        category: 'architecture',
        severity: 'error',
        filePath: edge.sourceFile,
        line: edge.line,
        message: `Layer "${srcLayer}" is not allowed to depend on "${dstLayer}" (${edge.sourceFile} -> ${edge.targetFile}).`,
        suggestion: `Move shared abstractions to an allowed dependency of "${srcLayer}" (${[...allowed].join(', ') || 'none'}).`,
      });
    }
  }
  return diagnostics;
}
