import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, validateConfig } from '../../src/core/config.js';
import { parseDocument } from '../../src/parsers/registry.js';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { indexRepository } from '../../src/indexer/indexer.js';

describe('Phase 3 Adversarial: Broken Syntax, Deep Nesting, Minified Bundles & Binary Disguises', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-adv-p3-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('survives severely broken TypeScript and 200-level nesting without crashing or overflowing stack', () => {
    const brokenTs = 'export function ((( { return ;;;; class Bad { method( { }';
    expect(() => parseDocument('broken.ts', brokenTs, DEFAULT_CONFIG)).not.toThrow();

    const nested = 'export const deep = ' + '('.repeat(200) + '1 + 2' + ')'.repeat(200) + ';';
    const res = parseDocument('deep.ts', nested, DEFAULT_CONFIG);
    expect(res).not.toBeNull();
    expect(res!.symbols.some((s) => s.name === 'deep')).toBe(true);
  });

  it('handles 50KB single-line minified JS cleanly', () => {
    const minified = 'export function m(){return 1;}' + 'var a=1;'.repeat(6000);
    const start = performance.now();
    const res = parseDocument('bundle.min.js', minified, DEFAULT_CONFIG);
    const elapsed = performance.now() - start;
    expect(res).not.toBeNull();
    expect(elapsed).toBeLessThan(1000);
  });

  it('handles malformed Python (mixed tabs/spaces, unclosed triple quotes) and UTF-8 BOM + CRLF', () => {
    const evilPy = '\uFEFF"""unclosed docstring\r\ndef fake(): pass\r\nclass Real:\r\n\tdef method(self):\r\n        return 1\r\n';
    expect(() => parseDocument('evil.py', evilPy, DEFAULT_CONFIG)).not.toThrow();

    const validBomPy = '\uFEFFdef hello_café():\r\n\t"""Doc"""\r\n    return 42\r\ndef bad_🚀(): pass\r\n';
    const parsed = parseDocument('bom.py', validBomPy, DEFAULT_CONFIG)!;
    expect(parsed.lineCount).toBe(5);
    expect(parsed.symbols.some((s) => s.name === 'hello_café')).toBe(true);
  });

  it('tolerates invalid JSON manifests and ignores binary files disguised as .ts or oversized files', () => {
    const badJson = parseDocument('package.json', '{ invalid: json,,,', DEFAULT_CONFIG);
    expect(badJson).not.toBeNull();
    expect(badJson!.symbols).toHaveLength(1);

    // Binary disguised as .ts + oversized file
    fs.writeFileSync(path.join(tmpDir, 'fake.ts'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    fs.writeFileSync(path.join(tmpDir, 'huge.ts'), 'export const x = 1;\n'.repeat(300));
    fs.writeFileSync(path.join(tmpDir, 'normal.ts'), 'export const ok = 1;\n');

    const cfg = validateConfig({ maxFileSizeBytes: 2048 });
    const ldb = new LatticeDatabase(':memory:');
    const repo = new LatticeRepository(ldb);
    const stats = indexRepository(tmpDir, cfg, repo, { parser: parseDocument });
    ldb.close();

    expect(stats.indexed).toBe(1);
    expect(stats.skipped).toBe(2);
    expect(stats.errors).toHaveLength(0);
  });
});
