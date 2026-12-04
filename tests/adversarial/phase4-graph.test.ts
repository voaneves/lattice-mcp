import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { buildDependencyGraph, findShortestPath } from '../../src/graph/graph-engine.js';
import { analyzeImpact } from '../../src/graph/impact.js';
import { buildContextBundle } from '../../src/graph/bundle.js';
import type { EdgeRecord, FileRecord } from '../../src/core/types.js';

function makeFile(p: string): FileRecord {
  return {
    path: p,
    language: 'typescript',
    sha256: p,
    sizeBytes: 100,
    lineCount: 10,
    mtimeMs: 1,
    indexedAt: '2026-01-01T00:00:00Z',
  };
}

function makeEdge(from: string, to: string): EdgeRecord {
  return {
    sourceFile: from,
    sourceSymbol: null,
    targetRaw: to,
    targetFile: to,
    targetSymbol: null,
    kind: 'imports',
    line: 1,
  };
}

describe('Phase 4 Adversarial: Deep Chains (2,500 nodes), Self-Loops, Large Cycles & Budget Edge Cases', () => {
  let tmpDir: string;
  let ldb: LatticeDatabase;
  let repo: LatticeRepository;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-adv-p4-'));
    ldb = new LatticeDatabase(':memory:');
    repo = new LatticeRepository(ldb);
  });

  afterEach(() => {
    ldb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('handles 2,500-node deep linear chain + 200-node cycle + self-loop without stack overflow', () => {
    const files: FileRecord[] = [];
    const edges: EdgeRecord[] = [];

    // 2,500-node chain: n0 -> n1 -> ... -> n2499
    for (let i = 0; i < 2500; i++) {
      files.push(makeFile(`chain/n${i}.ts`));
      if (i > 0) {
        edges.push(makeEdge(`chain/n${i - 1}.ts`, `chain/n${i}.ts`));
      }
    }

    // 200-node cycle: c0 -> c1 -> ... -> c199 -> c0
    for (let i = 0; i < 200; i++) {
      files.push(makeFile(`cycle/c${i}.ts`));
      edges.push(makeEdge(`cycle/c${i}.ts`, `cycle/c${(i + 1) % 200}.ts`));
    }

    // Self-loop: self.ts -> self.ts
    files.push(makeFile('self.ts'));
    edges.push(makeEdge('self.ts', 'self.ts'));

    const graph = buildDependencyGraph(files, edges);
    expect(graph.cycles.length).toBe(2);
    const cycleSizes = graph.cycles.map((c) => c.length).sort((a, b) => a - b);
    expect(cycleSizes).toEqual([1, 200]);

    const sp = findShortestPath(graph, 'chain/n0.ts', 'chain/n15.ts', 20);
    expect(sp.found).toBe(true);
    expect(sp.hops).toBe(15);

    const unreachable = findShortestPath(graph, 'self.ts', 'chain/n0.ts');
    expect(unreachable.found).toBe(false);
    expect(unreachable.hops).toBe(-1);
  });

  it('handles negative/zero/tiny maxTokens and non-existent targets safely', () => {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'a.ts'), 'export function alpha() { return 123456789; }\n');

    repo.upsertFileBundle(
      {
        path: 'src/a.ts',
        language: 'typescript',
        sha256: 'a',
        sizeBytes: 50,
        lineCount: 1,
        mtimeMs: 1,
        indexedAt: '2026-01-01T00:00:00Z',
      },
      [
        {
          filePath: 'src/a.ts',
          name: 'alpha',
          qualifiedName: 'alpha',
          kind: 'function',
          exported: true,
          startLine: 1,
          endLine: 1,
          signature: 'export function alpha()',
          doc: 'Alpha symbol',
          complexity: 1,
          bodyHash: 'ha',
        },
      ],
      [],
      [],
    );

    const missingImpact = analyzeImpact(repo, 'does/not/exist.ts');
    expect(missingImpact.resolvedFiles).toEqual([]);
    expect(missingImpact.riskScore).toBe(0);

    for (const budget of [-50, 0, 5]) {
      const bundle = buildContextBundle(repo, tmpDir, 'alpha', { maxTokens: budget });
      expect(bundle.usedTokens).toBeLessThanOrEqual(Math.max(0, budget));
      expect(bundle.includedItems).toHaveLength(0);
    }
  });
});
