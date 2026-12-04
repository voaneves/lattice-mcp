import type { AuditReport, Severity } from '../core/types.js';

export type AuditOutputFormat = 'text' | 'json' | 'markdown' | 'sarif';

const RULE_DESCRIPTIONS: Record<string, string> = {
  'lattice/no-dependency-cycles': 'Circular dependency detected between modules.',
  'lattice/layer-boundary': 'Module imports a forbidden architectural layer.',
  'lattice/max-cyclomatic-complexity': 'Function or method exceeds configured cyclomatic complexity threshold.',
  'lattice/max-file-lines': 'Source file exceeds configured line count limit.',
  'lattice/high-fan-out': 'Module imports too many internal dependencies.',
  'lattice/high-fan-in': 'Module is a high-centrality hub with high fan-in.',
  'lattice/no-dead-exports': 'Exported symbol has no detected internal references.',
  'lattice/no-hardcoded-secrets': 'Hardcoded credential or private key detected.',
  'lattice/no-high-entropy-secret': 'High-entropy secret literal assigned in code.',
  'lattice/no-dynamic-eval': 'Dynamic eval or Function constructor sink detected.',
  'lattice/docs-broken-link': 'Relative Markdown link does not resolve inside repository.',
};

function sarifLevel(sev: Severity): 'error' | 'warning' | 'note' {
  if (sev === 'error') return 'error';
  if (sev === 'warning') return 'warning';
  return 'note';
}

export function formatAuditAsText(report: AuditReport): string {
  const lines: string[] = [
    `LatticeMCP Audit — Health Score: ${report.healthScore}/100 (Grade ${report.grade})`,
    `Files: ${report.summary.totalFiles} | Symbols: ${report.summary.totalSymbols} | Edges: ${report.summary.totalEdges} | Cycles: ${report.summary.cycleCount}`,
    `Findings: ${report.summary.errors} error(s), ${report.summary.warnings} warning(s), ${report.summary.infos} info(s)`,
  ];

  if (report.diagnostics.length > 0) {
    lines.push('');
    for (const d of report.diagnostics) {
      lines.push(
        `[${d.severity.toUpperCase()}] ${d.ruleId} ${d.filePath}:${d.line} — ${d.message}`,
      );
      if (d.suggestion) {
        lines.push(`   ↳ ${d.suggestion}`);
      }
    }
  }
  return lines.join('\n');
}

export function formatAuditAsMarkdown(report: AuditReport): string {
  const lines: string[] = [
    `# LatticeMCP Architecture & Security Audit`,
    `- **Health Score**: **${report.healthScore}/100** (Grade **${report.grade}**)`,
    `- **Generated**: ${report.generatedAt}`,
    `- **Scope**: ${report.summary.totalFiles} files, ${report.summary.totalSymbols} symbols, ${report.summary.totalEdges} edges`,
    `- **Summary**: ${report.summary.errors} errors, ${report.summary.warnings} warnings, ${report.summary.infos} info, ${report.summary.cycleCount} dependency cycles`,
    '',
  ];

  if (report.diagnostics.length === 0) {
    lines.push('No guardrail violations detected.');
    return lines.join('\n');
  }

  lines.push('| Severity | Rule | Location | Message |', '|---|---|---|---|');
  for (const d of report.diagnostics) {
    const msg = d.message.replace(/\|/g, '\\|');
    lines.push(`| ${d.severity} | \`${d.ruleId}\` | \`${d.filePath}:${d.line}\` | ${msg} |`);
  }
  return lines.join('\n');
}

export function formatAuditAsSarif(report: AuditReport): string {
  const ruleIds = new Set<string>(report.diagnostics.map((d) => d.ruleId));
  const rules = [...ruleIds].sort().map((id) => ({
    id,
    name: id.replace('lattice/', ''),
    shortDescription: {
      text: RULE_DESCRIPTIONS[id] ?? id,
    },
  }));

  const results = report.diagnostics.map((d) => ({
    ruleId: d.ruleId,
    level: sarifLevel(d.severity),
    message: { text: d.message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: {
            uri: encodeURI(d.filePath.replace(/\\/g, '/')),
            uriBaseId: '%SRCROOT%',
          },
          region: {
            startLine: Math.max(1, d.line),
            ...(d.endLine && d.endLine >= d.line ? { endLine: d.endLine } : {}),
          },
        },
      },
    ],
  }));

  const sarif = {
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'LatticeMCP',
            version: '1.0.0',
            informationUri: 'https://github.com/voaneves/lattice-mcp',
            rules,
          },
        },
        results,
        properties: {
          healthScore: report.healthScore,
          grade: report.grade,
        },
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}

export function formatAuditReport(report: AuditReport, format: AuditOutputFormat): string {
  if (format === 'json') return JSON.stringify(report, null, 2);
  if (format === 'markdown') return formatAuditAsMarkdown(report);
  if (format === 'sarif') return formatAuditAsSarif(report);
  return formatAuditAsText(report);
}
