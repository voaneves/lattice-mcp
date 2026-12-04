import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateConfig, loadConfig } from '../../src/core/config.js';
import { resolveSafePath, isSafePattern, matchGlob } from '../../src/core/security.js';

describe('Phase 1 Adversarial: Security, Path Jail, Config & ReDoS', () => {
  let tmpDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-adv-p1-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-outside-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'ok.ts'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET\n');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('blocks POSIX and Windows path traversal attacks', () => {
    const attacks = [
      '../../etc/passwd',
      '..\\..\\Windows\\System32\\drivers\\etc\\hosts',
      'src/../../outside.txt',
      './../../../secret',
      '\\\\evil-server\\share\\secret.txt',
      '//evil-server/share/secret.txt',
      'D:relative-drive-quirk.txt',
      'src/ok.ts\0.txt',
      '   ',
      '',
    ];
    for (const payload of attacks) {
      expect(() => resolveSafePath(tmpDir, payload)).toThrow();
    }
  });

  it('blocks alternate drive or explicit outside absolute path', () => {
    expect(() => resolveSafePath(tmpDir, outsideDir)).toThrow(/escapes repository root/);
    expect(() => resolveSafePath(tmpDir, path.join(outsideDir, 'secret.txt'))).toThrow(/escapes repository root/);
  });

  it('blocks symlink/junction pointing outside repository root', () => {
    const linkPath = path.join(tmpDir, 'escape-link');
    let created = false;
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(outsideDir, linkPath, linkType);
      created = true;
    } catch {
      created = false;
    }
    if (created) {
      expect(() => resolveSafePath(tmpDir, 'escape-link/secret.txt')).toThrow(/escapes repository root/);
      expect(() => resolveSafePath(tmpDir, 'escape-link/new-file.txt')).toThrow(/escapes repository root/);
    } else {
      // Fallback: ensure realpath comparison still enforces root boundary
      expect(() => resolveSafePath(tmpDir, path.join(outsideDir, 'secret.txt'))).toThrow();
    }
  });

  it('rejects prototype pollution and malformed config payloads', () => {
    const protoPayload = JSON.parse('{"__proto__": {"polluted": true}, "chunkMaxLines": 40}');
    expect(() => validateConfig(protoPayload)).toThrow(/Forbidden configuration key/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    expect(() => validateConfig({ constructor: {} })).toThrow(/Forbidden configuration key/);
    expect(() => validateConfig('not-an-object')).toThrow();
    expect(() => validateConfig([])).toThrow();
    expect(() => validateConfig({ dbPath: '../../evil.sqlite' })).toThrow();
    expect(() => validateConfig({ maxFileSizeBytes: 99999999999 })).toThrow();
    expect(() => validateConfig({ include: new Array(201).fill('*.ts') })).toThrow();

    fs.writeFileSync(path.join(tmpDir, 'lattice.config.json'), '{ broken json');
    expect(() => loadConfig(tmpDir)).toThrow(/Invalid JSON/);
  });

  it('neutralizes ReDoS-style wildcard glob patterns in bounded linear time', () => {
    const nastyGlob = 'a*a*a*a*a*a*a*a*a*a*a*a*b';
    expect(isSafePattern(nastyGlob)).toBe(false);
    expect(isSafePattern('src/***/*.ts')).toBe(false);

    const start = performance.now();
    const matched = matchGlob('a*a*a*a*a*a*a*a*b', 'a'.repeat(40000) + 'c');
    const elapsed = performance.now() - start;

    expect(matched).toBe(false);
    expect(elapsed).toBeLessThan(50);
  });
});
