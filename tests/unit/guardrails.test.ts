import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateConfig } from '../../src/core/config.js';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { indexRepository } from '../../src/indexer/indexer.js';
import { parseDocument } from '../../src/parsers/registry.js';
import { resolveRepositoryEdges } from '../../src/graph/resolver.js';
import { runAudit, hasFailingDiagnostics } from '../../src/guardrails/runner.js';
import { formatAuditReport } from '../../src/guardrails/formatters.js';

describe('Phase 5: Guardrails, Health Score & SARIF 2.1.0 unit tests', () => {
  let tmpDir: string;
  let ldb: LatticeDatabase;
  let repo: LatticeRepository;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-guard-'));
    fs.mkdirSync(path.join(tmpDir, 'src/core'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'src/api'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'docs'), { recursive: true });

    // Layer violation: core imports api
    fs.writeFileSync(
      path.join(tmpDir, 'src/core/a.ts'),
      `import { handler } from '../api/handler.js';\nexport function coreFn(x: number) {\n  if (x > 1 && x < 2 || x === 3 || x === 4 || x === 5) { return handler(); }\n  return 0;\n}\n`,
    );
    // Cycle: api/handler -> core/a -> api/handler
    fs.writeFileSync(
      path.join(tmpDir, 'src/api/handler.ts'),
      `import { coreFn } from '../core/a.js';\nexport function handler() { return 1; }\nexport function unusedExport() { return coreFn(1); }\n`,
    );
    // Security: synthetic secret & suppressed secret
    const synthAws = 'AKIA' + '1234567890ABCDEF';
    fs.writeFileSync(
      path.join(tmpDir, 'src/api/secrets.ts'),
      `export const liveKey = "${synthAws}";\n// lattice-ignore-next-line\nexport const ignoredKey = "${synthAws}";\n`,
    );
    // Broken markdown link
    fs.writeFileSync(
      path.join(tmpDir, 'docs/guide.md'),
      `# Guide\nSee [missing](../src/missing.ts) and [ok](../src/api/handler.ts).\n`,
    );

    const cfg = validateConfig({
      guardrails: {
        maxCyclomaticComplexity: 4,
        entrypoints: ['src/api/secrets.ts'],
      },
      layers: [
        { name: 'core', patterns: ['src/core/**'], allowedDependencies: [] },
        { name: 'api', patterns: ['src/api/**'], allowedDependencies: ['core'] },
      ],
    });

    ldb = new LatticeDatabase(':memory:');
    repo = new LatticeRepository(ldb);
    indexRepository(tmpDir, cfg, repo, { parser: parseDocument });
    resolveRepositoryEdges(tmpDir, repo);
  });

  afterEach(() => {
    ldb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects cycles, layer violations, complexity, dead exports, secrets (with ignore), and docs drift', () => {
    const cfg = validateConfig({
      guardrails: {
        maxCyclomaticComplexity: 4,
        entrypoints: ['src/api/secrets.ts'],
      },
      layers: [
        { name: 'core', patterns: ['src/core/**'], allowedDependencies: [] },
        { name: 'api', patterns: ['src/api/**'], allowedDependencies: ['core'] },
      ],
    });

    const report = runAudit(tmpDir, cfg, repo);
    const ruleIds = report.diagnostics.map((d) => d.ruleId);

    expect(ruleIds).toContain('lattice/no-dependency-cycles');
    expect(ruleIds).toContain('lattice/layer-boundary');
    expect(ruleIds).toContain('lattice/max-cyclomatic-complexity');
    expect(ruleIds).toContain('lattice/no-dead-exports');
    expect(ruleIds).toContain('lattice/no-hardcoded-secrets');
    expect(ruleIds).toContain('lattice/docs-broken-link');

    // Only 1 secret error (ignoredKey was suppressed by lattice-ignore-next-line)
    const secretFindings = report.diagnostics.filter((d) => d.ruleId === 'lattice/no-hardcoded-secrets');
    expect(secretFindings).toHaveLength(1);
    expect(secretFindings[0]!.line).toBe(1);

    expect(report.healthScore).toBeLessThan(80);
    expect(hasFailingDiagnostics(report, 'error')).toBe(true);
    expect(repo.getLatestAuditSnapshot()?.healthScore).toBe(report.healthScore);
  });

  it('formats SARIF 2.1.0, Markdown and text cleanly', () => {
    const cfg = validateConfig({});
    const report = runAudit(tmpDir, cfg, repo);

    const sarifRaw = formatAuditReport(report, 'sarif');
    const sarif = JSON.parse(sarifRaw) as {
      version: string;
      runs: Array<{ tool: { driver: { name: string; rules: unknown[] } }; results: unknown[] }>;
    };
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs[0]!.tool.driver.name).toBe('LatticeMCP');
    expect(sarif.runs[0]!.results.length).toBe(report.diagnostics.length);

    const md = formatAuditReport(report, 'markdown');
    expect(md).toContain('# LatticeMCP Architecture & Security Audit');
    const txt = formatAuditReport(report, 'text');
    expect(txt).toContain('Health Score:');
  });
});
