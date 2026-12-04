import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../../src/cli.js';
import { loadConfig } from '../../src/core/config.js';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { indexRepository } from '../../src/indexer/indexer.js';
import { parseDocument } from '../../src/parsers/registry.js';
import { resolveRepositoryEdges } from '../../src/graph/resolver.js';
import { startHttpServer, type RunningHttpServer } from '../../src/server/http-server.js';

describe('Phase 7: CLI & HTTP Server integration tests', () => {
  let repoDir: string;
  let db: LatticeDatabase;
  let repo: LatticeRepository;
  let running: RunningHttpServer | null = null;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-cli-http-'));
    fs.cpSync(path.resolve('tests/fixtures/sample-repo'), repoDir, { recursive: true });
  });

  afterEach(async () => {
    if (running) {
      await running.close();
      running = null;
    }
    db?.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('executes CLI commands (init, index, search, impact, path, bundle, audit, doctor)', async () => {
    expect(await runCli(['--help'])).toBe(0);
    expect(await runCli(['--version'])).toBe(0);
    expect(await runCli(['init', '--root', repoDir])).toBe(0);
    expect(fs.existsSync(path.join(repoDir, 'lattice.config.json'))).toBe(true);

    expect(await runCli(['index', repoDir, '--json'])).toBe(0);
    expect(await runCli(['search', 'ImpactService', '--root', repoDir, '--json'])).toBe(0);
    expect(await runCli(['impact', 'src/core/math.ts', '--root', repoDir, '--json'])).toBe(0);
    expect(await runCli(['path', 'src/services/impact-service.ts', 'src/core/math.ts', '--root', repoDir])).toBe(0);
    expect(await runCli(['bundle', 'computeRiskWeight', '--root', repoDir, '--tokens', '1200'])).toBe(0);
    expect(await runCli(['audit', '--root', repoDir, '--format', 'sarif'])).toBe(0);
    expect(await runCli(['doctor', '--root', repoDir, '--json'])).toBe(0);
  });

  it('serves dashboard assets and all /api/* endpoints over localhost HTTP', async () => {
    const config = loadConfig(repoDir);
    db = new LatticeDatabase(path.join(repoDir, config.dbPath));
    repo = new LatticeRepository(db);
    indexRepository(repoDir, config, repo, { parser: parseDocument });
    resolveRepositoryEdges(repoDir, repo);

    running = await startHttpServer({ rootDir: repoDir, config, db, repo }, { port: 0 });
    const base = running.url;

    const htmlRes = await fetch(`${base}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(await htmlRes.text()).toContain('LatticeMCP');

    const jsRes = await fetch(`${base}/app.js`);
    expect(jsRes.status).toBe(200);

    const cssRes = await fetch(`${base}/styles.css`);
    expect(cssRes.status).toBe(200);

    const overview = (await (await fetch(`${base}/api/overview`)).json()) as { stats: { totalFiles: number } };
    expect(overview.stats.totalFiles).toBe(7);

    const graph = (await (await fetch(`${base}/api/graph`)).json()) as { nodes: unknown[]; edges: unknown[] };
    expect(graph.nodes.length).toBe(7);

    const search = (await (await fetch(`${base}/api/search?q=computeRiskWeight`)).json()) as { count: number };
    expect(search.count).toBeGreaterThan(0);

    const impact = (await (await fetch(`${base}/api/impact?target=src/core/math.ts`)).json()) as { riskScore: number };
    expect(impact.riskScore).toBeGreaterThan(0);

    const pathRes = (await (await fetch(`${base}/api/path?from=src/services/impact-service.ts&to=src/core/math.ts`)).json()) as { found: boolean };
    expect(pathRes.found).toBe(true);

    const sarifRes = await fetch(`${base}/api/audit?format=sarif`);
    expect(sarifRes.status).toBe(200);
    expect(((await sarifRes.json()) as { version: string }).version).toBe('2.1.0');

    const bundleRes = await fetch(`${base}/api/bundle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'ImpactService', maxTokens: 1500 }),
    });
    expect(bundleRes.status).toBe(200);
    const bundleJson = (await bundleRes.json()) as { usedTokens: number; budgetTokens: number };
    expect(bundleJson.usedTokens).toBeLessThanOrEqual(1500);

    const fileRes = await fetch(`${base}/api/file?path=src/core/math.ts`);
    expect(fileRes.status).toBe(200);
    expect(((await fileRes.json()) as { content: string }).content).toContain('computeRiskWeight');
  });
});
