import type { AuditReport, Diagnostic, LatticeConfig, Severity } from '../core/types.js';
import type { LatticeRepository } from '../storage/repository.js';
import { buildDependencyGraph } from '../graph/graph-engine.js';
import { checkCyclesRule } from './rules/cycles-rule.js';
import { checkLayersRule } from './rules/layers-rule.js';
import { checkComplexityRule } from './rules/complexity-rule.js';
import { checkDeadExportsRule } from './rules/dead-exports-rule.js';
import { checkSecretsRule } from './rules/secrets-rule.js';
import { checkDocsDriftRule } from './rules/docs-drift-rule.js';

const SEVERITY_ORDER: Record<Severity, number> = {
  error: 0,
  warning: 1,
  info: 2,
};

export function computeGrade(score: number): AuditReport['grade'] {
  if (score >= 95) return 'A+';
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

export function computeHealthScore(diagnostics: Diagnostic[]): number {
  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const d of diagnostics) {
    if (d.severity === 'error') errors++;
    else if (d.severity === 'warning') warnings++;
    else infos++;
  }
  // Bounded category-aware deduction so a single noisy info rule can't tank score to 0
  const penalty =
    Math.min(70, errors * 12) +
    Math.min(25, warnings * 3) +
    Math.min(10, Math.floor(infos * 0.5));
  return Math.max(0, Math.min(100, 100 - penalty));
}

export function runAudit(
  rootDir: string,
  config: LatticeConfig,
  repo: LatticeRepository,
  options: { saveSnapshot?: boolean } = {},
): AuditReport {
  const files = repo.getAllFiles();
  const symbols = repo.getAllSymbols();
  const edges = repo.getAllEdges();
  const graph = buildDependencyGraph(files, edges);

  const diagnostics: Diagnostic[] = [];

  if (config.guardrails.detectCycles) {
    diagnostics.push(...checkCyclesRule(graph));
  }
  diagnostics.push(...checkLayersRule(graph, config));
  diagnostics.push(...checkComplexityRule(files, symbols, graph, config));

  if (config.guardrails.detectDeadExports) {
    diagnostics.push(...checkDeadExportsRule(rootDir, symbols, edges, config));
  }
  if (config.guardrails.detectSecrets) {
    diagnostics.push(...checkSecretsRule(rootDir, files));
  }
  if (config.guardrails.detectDocsDrift) {
    diagnostics.push(...checkDocsDriftRule(rootDir, edges));
  }

  diagnostics.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.filePath.localeCompare(b.filePath) ||
      a.line - b.line,
  );

  const errors = diagnostics.filter((d) => d.severity === 'error').length;
  const warnings = diagnostics.filter((d) => d.severity === 'warning').length;
  const infos = diagnostics.filter((d) => d.severity === 'info').length;
  const healthScore = computeHealthScore(diagnostics);

  const report: AuditReport = {
    generatedAt: new Date().toISOString(),
    rootDir,
    healthScore,
    grade: computeGrade(healthScore),
    summary: {
      totalFiles: files.length,
      totalSymbols: symbols.length,
      totalEdges: edges.length,
      errors,
      warnings,
      infos,
      cycleCount: graph.cycles.length,
    },
    diagnostics,
  };

  if (options.saveSnapshot !== false) {
    repo.saveAuditSnapshot(report);
  }

  return report;
}

export function hasFailingDiagnostics(report: AuditReport, failOn: 'none' | Severity): boolean {
  if (failOn === 'none') return false;
  if (failOn === 'error') return report.summary.errors > 0;
  if (failOn === 'warning') return report.summary.errors > 0 || report.summary.warnings > 0;
  return report.diagnostics.length > 0;
}
