import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.js';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { indexRepository } from '../../src/indexer/indexer.js';
import { parseDocument } from '../../src/parsers/registry.js';
import { resolveRepositoryEdges } from '../../src/graph/resolver.js';
import { buildDependencyGraph, findShortestPath } from '../../src/graph/graph-engine.js';
import { analyzeImpact } from '../../src/graph/impact.js';
import { hybridSearch } from '../../src/graph/search.js';
import { buildContextBundle } from '../../src/graph/bundle.js';

describe('Phase 4: Graph Engine, Resolver, Impact, Search & Context Bundle', () => {
  let repoDir: string;
  let ldb: LatticeDatabase;
  let repo: LatticeRepository;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-graph-'));
    fs.cpSync(path.resolve('tests/fixtures/sample-repo'), repoDir, { recursive: true });
    const cfg = loadConfig(repoDir);
    ldb = new LatticeDatabase(':memory:');
    repo = new LatticeRepository(ldb);
    indexRepository(repoDir, cfg, repo, { parser: parseDocument });
    resolveRepositoryEdges(repoDir, repo);
  });

  afterEach(() => {
    ldb.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('resolves tsconfig paths, NodeNext .js->.ts imports, Python relative imports and doc links', () => {
    const edges = repo.getAllEdges();
    expect(
      edges.some(
        (e) =>
          e.sourceFile === 'src/services/impact-service.ts' &&
          e.targetFile === 'src/core/math.ts' &&
          e.kind === 'imports',
      ),
    ).toBe(true);
    expect(
      edges.some(
        (e) =>
          e.sourceFile === 'py/engine.py' &&
          e.targetFile === 'py/utils.py' &&
          e.kind === 'imports',
      ),
    ).toBe(true);
    expect(
      edges.some(
        (e) =>
          e.sourceFile === 'docs/README.md' &&
          e.targetRaw === 'src/core/math.ts' &&
          e.targetFile === 'src/core/math.ts',
      ),
    ).toBe(true);
  });

  it('computes PageRank centrality, shortest path and transitive blast radius', () => {
    const graph = buildDependencyGraph(repo.getAllFiles(), repo.getAllEdges());
    const mathInfo = graph.nodeInfo.get('src/core/math.ts')!;
    const svcInfo = graph.nodeInfo.get('src/services/impact-service.ts')!;
    expect(mathInfo.fanIn).toBe(1);
    expect(mathInfo.pageRank).toBeGreaterThanOrEqual(svcInfo.pageRank);

    const shortest = findShortestPath(graph, 'src/services/impact-service.ts', 'src/core/math.ts');
    expect(shortest.found).toBe(true);
    expect(shortest.hops).toBe(1);

    const impact = analyzeImpact(repo, 'src/core/math.ts');
    expect(impact.directDependents.map((d) => d.filePath)).toContain('src/services/impact-service.ts');
    expect(impact.riskScore).toBeGreaterThan(0);
  });

  it('ranks exact hybrid search matches higher and strictly obeys maxTokens in context_bundle', () => {
    const hits = hybridSearch(repo, 'computeRiskWeight');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.name).toBe('computeRiskWeight');
    expect(hits[0]!.scoreBreakdown.exactBoost).toBe(3);

    const bundle = buildContextBundle(repo, repoDir, 'ImpactService', { maxTokens: 450 });
    expect(bundle.usedTokens).toBeLessThanOrEqual(450);
    expect(bundle.includedItems.length).toBeGreaterThan(0);
    expect(bundle.markdown).toContain('ImpactService');
  });
});
