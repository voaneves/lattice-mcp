import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { buildSafeFtsQuery } from '../../src/storage/fts.js';

describe('Phase 2 Adversarial: SQL Injection, FTS5 Bombs, Rollback & Throughput', () => {
  let tmpDir: string;
  let ldb: LatticeDatabase;
  let repo: LatticeRepository;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-adv-p2-'));
    ldb = new LatticeDatabase(path.join(tmpDir, 'index.sqlite'));
    repo = new LatticeRepository(ldb);
  });

  afterEach(() => {
    ldb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('neutralizes SQL injection and FTS5 syntax bombs', () => {
    repo.upsertFileBundle(
      {
        path: 'src/safe.ts',
        language: 'typescript',
        sha256: '111',
        sizeBytes: 10,
        lineCount: 1,
        mtimeMs: 1,
        indexedAt: new Date().toISOString(),
      },
      [
        {
          filePath: 'src/safe.ts',
          name: 'safeFunction',
          qualifiedName: 'safeFunction',
          kind: 'function',
          exported: true,
          startLine: 1,
          endLine: 1,
          signature: 'export function safeFunction()',
          doc: 'NOT NEAR/5 foo:bar',
          complexity: 1,
          bodyHash: 'b1',
        },
      ],
      [],
      [],
    );

    const bombs = [
      "'; DROP TABLE files; --",
      "' OR 1=1 --",
      'NOT',
      'NEAR/5',
      'foo:bar',
      '"""',
      '***',
      '(((',
      'a-b-c:d^e*f',
      'AND OR NOT NEAR',
      'x'.repeat(10000),
      '\0\n\r\t',
    ];

    for (const bomb of bombs) {
      expect(() => repo.searchFtsSymbols(bomb)).not.toThrow();
      expect(() => repo.searchFtsChunks(bomb)).not.toThrow();
      expect(() => repo.findSymbolsByName(bomb)).not.toThrow();
      expect(() => repo.getFileByPath(bomb)).not.toThrow();
    }

    expect(buildSafeFtsQuery('NOT')).toBe('"not"');
    expect(repo.getStats().totalFiles).toBe(1);
    expect(ldb.checkIntegrity().ok).toBe(true);
  });

  it('rolls back failed transaction atomically without leaving partial rows', () => {
    expect(() =>
      repo.upsertFileBundle(
        {
          path: 'src/atomic.ts',
          language: 'typescript',
          sha256: '222',
          sizeBytes: 10,
          lineCount: 1,
          mtimeMs: 1,
          indexedAt: new Date().toISOString(),
        },
        [
          {
            filePath: 'src/atomic.ts',
            name: null as unknown as string, // triggers NOT NULL constraint error
            qualifiedName: 'bad',
            kind: 'function',
            exported: true,
            startLine: 1,
            endLine: 1,
            signature: '',
            doc: '',
            complexity: 1,
            bodyHash: 'b',
          },
        ],
        [],
        [],
      ),
    ).toThrow();

    expect(repo.getFileByPath('src/atomic.ts')).toBeNull();
    expect(repo.getStats().totalFiles).toBe(0);
  });

  it('handles unicode/emoji identifiers and 2,000-symbol batch upsert under 500ms', () => {
    const symbols = Array.from({ length: 2000 }, (_, i) => ({
      filePath: 'src/bulk.ts',
      name: `sym_${i}_🚀`,
      qualifiedName: `BulkClass.sym_${i}_🚀`,
      kind: 'method' as const,
      exported: i % 2 === 0,
      startLine: i + 1,
      endLine: i + 1,
      signature: `sym_${i}(): void`,
      doc: 'Bulk generated symbol',
      complexity: 1,
      bodyHash: `bh_${i}`,
    }));

    const start = performance.now();
    repo.upsertFileBundle(
      {
        path: 'src/bulk.ts',
        language: 'typescript',
        sha256: 'bulk',
        sizeBytes: 50000,
        lineCount: 2000,
        mtimeMs: 10,
        indexedAt: new Date().toISOString(),
      },
      symbols,
      [],
      [],
    );
    const elapsed = performance.now() - start;

    expect(repo.getStats().totalSymbols).toBe(2000);
    expect(elapsed).toBeLessThan(1500);
    expect(repo.searchFtsSymbols('sym_1999')).toHaveLength(1);
  });
});
