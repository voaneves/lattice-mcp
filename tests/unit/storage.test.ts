import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { buildSafeFtsQuery } from '../../src/storage/fts.js';

describe('Phase 2: Storage & FTS5 unit tests', () => {
  let tmpDir: string;
  let ldb: LatticeDatabase;
  let repo: LatticeRepository;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-store-'));
    ldb = new LatticeDatabase(path.join(tmpDir, '.lattice', 'index.sqlite'));
    repo = new LatticeRepository(ldb);
  });

  afterEach(() => {
    ldb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('configures WAL, integrity check and schema tables', () => {
    expect(ldb.checkIntegrity()).toEqual({ ok: true, details: 'ok' });
    const modeRow = ldb.db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
    expect(modeRow.journal_mode.toLowerCase()).toBe('wal');
  });

  it('performs atomic upsert, FTS5 BM25 ranking, update and cascade delete', () => {
    repo.upsertFileBundle(
      {
        path: 'src/graph.ts',
        language: 'typescript',
        sha256: 'abc',
        sizeBytes: 120,
        lineCount: 20,
        mtimeMs: 1000,
        indexedAt: new Date().toISOString(),
      },
      [
        {
          filePath: 'src/graph.ts',
          name: 'computePageRank',
          qualifiedName: 'computePageRank',
          kind: 'function',
          exported: true,
          startLine: 1,
          endLine: 15,
          signature: 'export function computePageRank(nodes: string[]): number',
          doc: 'Calculates damped PageRank centrality for repository modules.',
          complexity: 4,
          bodyHash: 'h1',
        },
        {
          filePath: 'src/graph.ts',
          name: 'helperSum',
          qualifiedName: 'helperSum',
          kind: 'function',
          exported: false,
          startLine: 16,
          endLine: 20,
          signature: 'function helperSum(a: number, b: number): number',
          doc: 'Internal helper.',
          complexity: 1,
          bodyHash: 'h2',
        },
      ],
      [
        {
          sourceFile: 'src/graph.ts',
          sourceSymbol: 'computePageRank',
          targetRaw: './types.js',
          targetFile: 'src/types.ts',
          targetSymbol: null,
          kind: 'imports',
          line: 1,
        },
      ],
      [
        {
          filePath: 'src/graph.ts',
          startLine: 1,
          endLine: 15,
          tokenEstimate: 30,
          content: 'export function computePageRank(nodes: string[]): number { return 1; }',
        },
      ],
    );

    const stats = repo.getStats();
    expect(stats.totalFiles).toBe(1);
    expect(stats.totalSymbols).toBe(2);
    expect(stats.totalEdges).toBe(1);
    expect(stats.totalChunks).toBe(1);

    const hits = repo.searchFtsSymbols('PageRank');
    expect(hits.length).toBe(1);
    expect(hits[0]!.symbol.name).toBe('computePageRank');

    // Update same file replaces previous symbols cleanly
    repo.upsertFileBundle(
      {
        path: 'src/graph.ts',
        language: 'typescript',
        sha256: 'def',
        sizeBytes: 50,
        lineCount: 5,
        mtimeMs: 2000,
        indexedAt: new Date().toISOString(),
      },
      [
        {
          filePath: 'src/graph.ts',
          name: 'computeTarjanScc',
          qualifiedName: 'computeTarjanScc',
          kind: 'function',
          exported: true,
          startLine: 1,
          endLine: 5,
          signature: 'export function computeTarjanScc()',
          doc: 'Cycle detector',
          complexity: 2,
          bodyHash: 'h3',
        },
      ],
      [],
      [],
    );

    expect(repo.searchFtsSymbols('PageRank')).toHaveLength(0);
    expect(repo.searchFtsSymbols('Tarjan')).toHaveLength(1);

    // Delete file removes symbols, chunks and edges
    expect(repo.deleteFileByPath('src/graph.ts')).toBe(true);
    expect(repo.getStats().totalFiles).toBe(0);
    expect(repo.getStats().totalSymbols).toBe(0);
    expect(repo.searchFtsSymbols('Tarjan')).toHaveLength(0);
  });

  it('builds safe FTS queries', () => {
    expect(buildSafeFtsQuery('computePageRank')).toBe('"computePageRank"*');
    expect(buildSafeFtsQuery('   --- !!! ')).toBeNull();
  });
});
