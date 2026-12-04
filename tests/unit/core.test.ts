import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, loadConfig, validateConfig } from '../../src/core/config.js';
import {
  resolveSafePath,
  toPosixPath,
  isBinaryBuffer,
  checkFileSize,
  escapeHtml,
  matchGlob,
} from '../../src/core/security.js';
import { IgnoreMatcher } from '../../src/core/ignore.js';
import { estimateTokens } from '../../src/core/tokens.js';

describe('Phase 1: Core unit tests', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-core-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.ts'), 'export const x = 1;\n');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('loads default config when lattice.config.json is absent', () => {
    const cfg = loadConfig(tmpDir);
    expect(cfg.dbPath).toBe(DEFAULT_CONFIG.dbPath);
    expect(cfg.guardrails.maxCyclomaticComplexity).toBe(15);
  });

  it('validates and merges partial config overrides', () => {
    const cfg = validateConfig({
      chunkMaxLines: 80,
      guardrails: { maxFileLines: 300, detectCycles: false },
      layers: [{ name: 'core', patterns: ['src/core/**'], allowedDependencies: [] }],
    });
    expect(cfg.chunkMaxLines).toBe(80);
    expect(cfg.guardrails.maxFileLines).toBe(300);
    expect(cfg.guardrails.detectCycles).toBe(false);
    expect(cfg.layers).toHaveLength(1);
  });

  it('resolves valid paths inside root and normalizes posix slashes', () => {
    const resolved = resolveSafePath(tmpDir, 'src\\app.ts', { mustExist: true });
    expect(toPosixPath(resolved)).toContain('/src/app.ts');
  });

  it('detects binary vs utf8 text buffers', () => {
    expect(isBinaryBuffer(Buffer.from('export const hello = "world";\n', 'utf8'))).toBe(false);
    expect(isBinaryBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]))).toBe(true);
    expect(checkFileSize(1024, 2048)).toBe(true);
    expect(checkFileSize(3000, 2048)).toBe(false);
  });

  it('respects .gitignore, .latticeignore and default ignores', () => {
    fs.writeFileSync(path.join(tmpDir, '.gitignore'), '*.log\nsecret_dir/\n');
    fs.writeFileSync(path.join(tmpDir, '.latticeignore'), 'generated/**\n');
    const matcher = new IgnoreMatcher(tmpDir, ['**/tmp/**']);

    expect(matcher.shouldIgnore('node_modules/pkg/index.js')).toBe(true);
    expect(matcher.shouldIgnore('app.log')).toBe(true);
    expect(matcher.shouldIgnore('secret_dir/key.txt')).toBe(true);
    expect(matcher.shouldIgnore('generated/schema.ts')).toBe(true);
    expect(matcher.shouldIgnore('src/tmp/cache.ts')).toBe(true);
    expect(matcher.shouldIgnore('src/app.ts')).toBe(false);
  });

  it('matches globs and estimates tokens deterministically', () => {
    expect(matchGlob('src/**/*.ts', 'src/core/types.ts')).toBe(true);
    expect(matchGlob('src/**/*.py', 'src/core/types.ts')).toBe(false);
    expect(escapeHtml('<script>"alert"</script>')).toBe('&lt;script&gt;&quot;alert&quot;&lt;/script&gt;');
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('export function calculatePageRank(nodes: Node[]): number { return 1; }')).toBeGreaterThan(8);
  });
});
