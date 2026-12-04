import type { Diagnostic, FileRecord, LatticeConfig, SymbolRecord } from '../../core/types.js';
import type { DependencyGraph } from '../../graph/graph-engine.js';

export function checkComplexityRule(
  files: FileRecord[],
  symbols: SymbolRecord[],
  graph: DependencyGraph,
  config: LatticeConfig,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const { maxCyclomaticComplexity, maxFileLines, maxFanOut, maxFanIn } = config.guardrails;

  for (const sym of symbols) {
    if (sym.complexity > maxCyclomaticComplexity) {
      diagnostics.push({
        ruleId: 'lattice/max-cyclomatic-complexity',
        category: 'complexity',
        severity: sym.complexity > maxCyclomaticComplexity * 1.5 ? 'error' : 'warning',
        filePath: sym.filePath,
        line: sym.startLine,
        endLine: sym.endLine,
        message: `Symbol "${sym.qualifiedName}" has cyclomatic complexity ${sym.complexity} (max ${maxCyclomaticComplexity}).`,
        suggestion: 'Decompose branching logic into smaller pure helper functions.',
      });
    }
  }

  for (const file of files) {
    if (file.lineCount > maxFileLines) {
      diagnostics.push({
        ruleId: 'lattice/max-file-lines',
        category: 'complexity',
        severity: 'warning',
        filePath: file.path,
        line: 1,
        endLine: file.lineCount,
        message: `File "${file.path}" has ${file.lineCount} lines (max ${maxFileLines}).`,
        suggestion: 'Split cohesive responsibilities into smaller focused modules.',
      });
    }

    const node = graph.nodeInfo.get(file.path);
    if (node) {
      if (node.fanOut > maxFanOut) {
        diagnostics.push({
          ruleId: 'lattice/high-fan-out',
          category: 'complexity',
          severity: 'warning',
          filePath: file.path,
          line: 1,
          message: `Module "${file.path}" imports ${node.fanOut} internal modules (max ${maxFanOut}).`,
          suggestion: 'Reduce coupling via a facade or cohesive sub-modules.',
        });
      }
      if (node.fanIn > maxFanIn) {
        diagnostics.push({
          ruleId: 'lattice/high-fan-in',
          category: 'complexity',
          severity: 'info',
          filePath: file.path,
          line: 1,
          message: `Module "${file.path}" is a high-centrality hub (${node.fanIn} dependents, max threshold ${maxFanIn}).`,
          suggestion: 'Keep public contracts backwards-compatible and well-tested.',
        });
      }
    }
  }

  return diagnostics;
}
