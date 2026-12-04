import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanContentForSecrets, shannonEntropy } from '../../src/guardrails/rules/secrets-rule.js';
import { checkDocsDriftRule } from '../../src/guardrails/rules/docs-drift-rule.js';
import { formatAuditAsSarif } from '../../src/guardrails/formatters.js';
import type { AuditReport } from '../../src/core/types.js';

describe('Phase 5 Adversarial: ReDoS, False-Positive Resistance, Traversal Links & SARIF Validation', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-adv-p5-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resists ReDoS payloads on 50KB single lines in under 50ms', () => {
    const evilLine = `const api_key = "${'a'.repeat(50000)}!`;
    const start = performance.now();
    const diags = scanContentForSecrets('src/evil.ts', evilLine);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(50);
    expect(Array.isArray(diags)).toBe(true);
  });

  it('distinguishes placeholder strings from genuine high-entropy tokens', () => {
    const placeholders = [
      'const api_key = "example_placeholder_token_123456";',
      'const secret = "dummy_test_secret_value_abcdef";',
      'const token = "xxxxxxxxxxxxxxxxxxxxxxxxxxxx";',
    ].join('\n');

    expect(scanContentForSecrets('src/config.ts', placeholders)).toHaveLength(0);

    // High-entropy synthetic token
    const highEntToken = 'Z9qK2mP8xR4vL7nW3cB6tY1jH5dF0sG';
    expect(shannonEntropy(highEntToken)).toBeGreaterThan(3.8);
    const real = scanContentForSecrets('src/prod.ts', `const api_key = "${highEntToken}";`);
    expect(real.some((d) => d.ruleId === 'lattice/no-high-entropy-secret')).toBe(true);

    // Synthetic GitHub token format
    const synthGh = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
    const ghFindings = scanContentForSecrets('src/prod.ts', `export const t = "${synthGh}";`);
    expect(ghFindings.some((d) => d.ruleId === 'lattice/no-hardcoded-secrets')).toBe(true);
  });

  it('flags Markdown links attempting directory traversal outside repo root as error', () => {
    const diags = checkDocsDriftRule(tmpDir, [
      {
        sourceFile: 'docs/README.md',
        sourceSymbol: null,
        targetRaw: '../../../../etc/passwd',
        targetFile: null,
        targetSymbol: null,
        kind: 'doc_link',
        line: 3,
      },
    ]);
    expect(diags).toHaveLength(1);
    expect(diags[0]!.severity).toBe('error');
    expect(diags[0]!.message).toContain('outside repository root');
  });

  it('produces valid SARIF 2.1.0 with URI-encoded paths and positive startLines', () => {
    const report: AuditReport = {
      generatedAt: '2026-12-03T00:00:00Z',
      rootDir: tmpDir,
      healthScore: 88,
      grade: 'B',
      summary: {
        totalFiles: 1,
        totalSymbols: 1,
        totalEdges: 0,
        errors: 0,
        warnings: 1,
        infos: 0,
        cycleCount: 0,
      },
      diagnostics: [
        {
          ruleId: 'lattice/docs-broken-link',
          category: 'docs',
          severity: 'warning',
          filePath: 'docs/my guide.md',
          line: 0,
          message: 'Broken link',
        },
      ],
    };

    const sarif = JSON.parse(formatAuditAsSarif(report)) as {
      $schema: string;
      version: string;
      runs: Array<{
        tool: { driver: { rules: Array<{ id: string }> } };
        results: Array<{
          level: string;
          locations: Array<{
            physicalLocation: { artifactLocation: { uri: string }; region: { startLine: number } };
          }>;
        }>;
      }>;
    };

    expect(sarif.$schema).toContain('sarif-schema-2.1.0');
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs[0]!.results[0]!.level).toBe('warning');
    expect(sarif.runs[0]!.results[0]!.locations[0]!.physicalLocation.artifactLocation.uri).toBe(
      'docs/my%20guide.md',
    );
    expect(sarif.runs[0]!.results[0]!.locations[0]!.physicalLocation.region.startLine).toBe(1);
  });
});
