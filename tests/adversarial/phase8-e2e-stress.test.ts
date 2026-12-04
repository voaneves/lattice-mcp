import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.js';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { startHttpServer, type RunningHttpServer } from '../../src/server/http-server.js';

function runNodeCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const cliPath = path.resolve('dist/cli.js');
    const child = spawn(process.execPath, [cliPath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('close', (code) => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

describe('Phase 8 Adversarial E2E Stress: CLI -> MCP Stdio -> Concurrent HTTP -> SQLite Integrity', () => {
  let repoDir: string;
  let running: RunningHttpServer | null = null;
  let db: LatticeDatabase | null = null;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-e2e-stress-'));
    fs.cpSync(path.resolve('tests/fixtures/sample-repo'), repoDir, { recursive: true });
  });

  afterEach(async () => {
    if (running) {
      await running.close();
      running = null;
    }
    if (db) {
      db.close();
      db = null;
    }
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('chains CLI index + SARIF audit -> MCP stdio child process -> concurrent HTTP API + SQLite integrity', async () => {
    // 1. CLI index + audit --format sarif
    const idxRes = await runNodeCli(['index', repoDir, '--json']);
    expect(idxRes.code).toBe(0);
    const idxJson = JSON.parse(idxRes.stdout) as { totals: { totalFiles: number } };
    expect(idxJson.totals.totalFiles).toBeGreaterThanOrEqual(7);

    const sarifRes = await runNodeCli(['audit', '--root', repoDir, '--format', 'sarif']);
    expect(sarifRes.code).toBe(0);
    const sarif = JSON.parse(sarifRes.stdout) as { version: string; runs: unknown[] };
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs).toHaveLength(1);

    // 2. Real child process MCP stdio session
    const cliPath = path.resolve('dist/cli.js');
    const mcpChild = spawn(process.execPath, [cliPath, 'mcp', '--root', repoDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let mcpOut = '';
    mcpChild.stdout.on('data', (d: Buffer) => {
      mcpOut += d.toString('utf8');
    });

    const mcpRequests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lattice_impact', arguments: { target: 'src/core/math.ts' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lattice_context_bundle', arguments: { query: 'ImpactService', maxTokens: 1500 } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lattice_audit', arguments: { format: 'json' } } },
    ];
    for (const req of mcpRequests) {
      mcpChild.stdin.write(`${JSON.stringify(req)}\n`);
    }
    mcpChild.stdin.end();

    const mcpExit = await new Promise<number | null>((resolve) => {
      mcpChild.on('close', resolve);
    });
    expect(mcpExit).toBe(0);
    const mcpResponses = mcpOut
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { jsonrpc: string; id: number; error?: unknown });
    expect(mcpResponses).toHaveLength(4);
    expect(mcpResponses.every((r) => r.jsonrpc === '2.0' && !r.error)).toBe(true);

    // 3. Concurrent HTTP API stress test
    const config = loadConfig(repoDir);
    db = new LatticeDatabase(path.join(repoDir, config.dbPath));
    const repo = new LatticeRepository(db);
    running = await startHttpServer({ rootDir: repoDir, config, db, repo }, { port: 0 });
    const base = running.url;

    const concurrent = await Promise.all([
      fetch(`${base}/`),
      fetch(`${base}/api/overview`),
      fetch(`${base}/api/graph`),
      fetch(`${base}/api/search?q=computeRiskWeight`),
      fetch(`${base}/api/impact?target=src/core/math.ts`),
      fetch(`${base}/api/audit?format=sarif`),
      fetch(`${base}/api/bundle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'ImpactService', maxTokens: 1200 }),
      }),
      fetch(`${base}/api/reindex`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
      fetch(`${base}/api/overview`),
      fetch(`${base}/api/graph`),
    ]);

    for (const resp of concurrent) {
      expect(resp.status).toBe(200);
    }

    // 4. Verify SQLite integrity after mixed CLI + MCP + HTTP concurrency
    expect(db.checkIntegrity()).toEqual({ ok: true, details: 'ok' });
  });
});
