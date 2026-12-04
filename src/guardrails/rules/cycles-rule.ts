import type { Diagnostic } from '../../core/types.js';
import type { DependencyGraph } from '../../graph/graph-engine.js';

export function checkCyclesRule(graph: DependencyGraph): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const cycle of graph.cycles) {
    const chain = [...cycle, cycle[0]!].join(' -> ');
    diagnostics.push({
      ruleId: 'lattice/no-dependency-cycles',
      category: 'architecture',
      severity: 'error',
      filePath: cycle[0]!,
      line: 1,
      message: `Circular dependency detected across ${cycle.length} module(s): ${chain}`,
      suggestion: 'Break the cycle by extracting shared interfaces/types into a lower-layer module.',
    });
  }
  return diagnostics;
}
