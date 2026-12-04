import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CONFIG,
  LatticeDatabase,
  LatticeRepository,
  analyzeImpact,
  buildContextBundle,
  hybridSearch,
  indexRepository,
  parseDocument,
  resolveRepositoryEdges,
  runAudit,
} from '../dist/index.js';

const FILE_COUNT = 500;
const SYMBOLS_PER_FILE = 10;

function generateSyntheticRepo(rootDir) {
  const layers = ['core', 'domain', 'services', 'api', 'utils'];
  for (const l of layers) {
    fs.mkdirSync(path.join(rootDir, 'src', l), { recursive: true });
  }

  for (let i = 0; i < FILE_COUNT; i++) {
    const layer = layers[i % layers.length];
    const lines = [];
    if (i > 0) {
      const depIdx = Math.max(0, i - 1);
      const depLayer = layers[depIdx % layers.length];
      lines.push(`import { fn_${depIdx}_0 } from '../${depLayer}/mod_${depIdx}.js';`);
    }
    if (i > 5) {
      const dep2Idx = i - 5;
      const dep2Layer = layers[dep2Idx % layers.length];
      lines.push(`import { fn_${dep2Idx}_1 } from '../${dep2Layer}/mod_${dep2Idx}.js';`);
    }
    for (let s = 0; s < SYMBOLS_PER_FILE; s++) {
      lines.push(
        `/** Synthetic benchmark function ${i}_${s} for structural graph evaluation. */`,
        `export function fn_${i}_${s}(x: number): number {`,
        `  if (x > ${s}) { return x + ${s}; }`,
        `  return x;`,
        `}`,
      );
    }
    fs.writeFileSync(path.join(rootDir, 'src', layer, `mod_${i}.ts`), lines.join('\n'));
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-bench-'));
try {
  generateSyntheticRepo(tmpRoot);
  const db = new LatticeDatabase(path.join(tmpRoot, '.lattice', 'index.sqlite'));
  const repo = new LatticeRepository(db);

  const t0 = performance.now();
  const cold = indexRepository(tmpRoot, DEFAULT_CONFIG, repo, { parser: parseDocument });
  const resolved = resolveRepositoryEdges(tmpRoot, repo);
  const coldMs = performance.now() - t0;

  const t1 = performance.now();
  const warmNoChange = indexRepository(tmpRoot, DEFAULT_CONFIG, repo, { parser: parseDocument });
  const warmNoChangeMs = performance.now() - t1;

  for (let i = 0; i < 5; i++) {
    const layer = ['core', 'domain', 'services', 'api', 'utils'][i % 5];
    fs.appendFileSync(path.join(tmpRoot, 'src', layer, `mod_${i}.ts`), '\nexport const bumped = true;\n');
  }
  const t2 = performance.now();
  const warmFive = indexRepository(tmpRoot, DEFAULT_CONFIG, repo, { parser: parseDocument });
  resolveRepositoryEdges(tmpRoot, repo);
  const warmFiveMs = performance.now() - t2;

  const searchTimes = [];
  for (let i = 0; i < 40; i++) {
    const q = `fn_${(i * 11) % FILE_COUNT}_3`;
    const ts = performance.now();
    hybridSearch(repo, q, { limit: 10 });
    searchTimes.push(performance.now() - ts);
  }
  searchTimes.sort((a, b) => a - b);
  const searchP95 = searchTimes[Math.floor(searchTimes.length * 0.95)];

  const tImpact = performance.now();
  const impact = analyzeImpact(repo, 'src/core/mod_0.ts');
  const impactMs = performance.now() - tImpact;

  const tBundle = performance.now();
  const bundle = buildContextBundle(repo, tmpRoot, 'fn_10_2', { maxTokens: 4000 });
  const bundleMs = performance.now() - tBundle;

  const tAudit = performance.now();
  const audit = runAudit(tmpRoot, DEFAULT_CONFIG, repo);
  const auditMs = performance.now() - tAudit;

  const stats = repo.getStats();
  db.close();

  console.log(
    JSON.stringify(
      {
        files: stats.totalFiles,
        symbols: stats.totalSymbols,
        edges: stats.totalEdges,
        resolvedEdges: resolved,
        coldIndexMs: Number(coldMs.toFixed(2)),
        warmNoChangeMs: Number(warmNoChangeMs.toFixed(2)),
        warmNoChangeSkipped: warmNoChange.skipped,
        warmFiveFilesMs: Number(warmFiveMs.toFixed(2)),
        warmFiveIndexed: warmFive.indexed,
        searchP95Ms: Number(searchP95.toFixed(2)),
        impactMs: Number(impactMs.toFixed(2)),
        impactTransitiveCount: impact.transitiveDependents.length,
        bundleMs: Number(bundleMs.toFixed(2)),
        bundleUsedTokens: bundle.usedTokens,
        auditMs: Number(auditMs.toFixed(2)),
        auditScore: audit.healthScore,
      },
      null,
      2,
    ),
  );
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
