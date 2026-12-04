import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../../src/cli.js';
import { loadConfig } from '../../src/core/config.js';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { indexRepository } from '../../src/indexer/indexer.js';
import { parseDocument } from '../../src/parsers/registry.js';
import { startHttpServer, type RunningHttpServer } from '../../src/server/http-server.js';

function rawHttpRequest(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('Phase 7 Adversarial: HTTP Traversal, XSS Safety, Oversized POST, CORS & CLI Errors', () => {
  let repoDir: string;
  let db: LatticeDatabase;
  let repo: LatticeRepository;
  let running: RunningHttpServer;

  beforeEach(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-adv-p7-'));
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    // File containing XSS payload inside symbol/doc/source
    fs.writeFileSync(
      path.join(repoDir, 'src', 'xss.ts'),
      `/** <img src=x onerror=alert(1)> */\nexport function evilTag() { return "<script>alert('xss')</script>"; }\n`,
    );

    const config = loadConfig(repoDir);
    db = new LatticeDatabase(':memory:');
    repo = new LatticeRepository(db);
    indexRepository(repoDir, config, repo, { parser: parseDocument });
    running = await startHttpServer({ rootDir: repoDir, config, db, repo }, { port: 0 });
  });

  afterEach(async () => {
    await running.close();
    db.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('blocks static asset path traversal and /api/file traversal attempts', async () => {
    const r1 = await rawHttpRequest(running.port, 'GET', '/../../package.json');
    expect([403, 404]).toContain(r1.status);
    expect(r1.body).not.toContain('"name": "lattice-mcp"');

    const r2 = await rawHttpRequest(running.port, 'GET', '/%2e%2e/%2e%2e/package.json');
    expect([403, 404]).toContain(r2.status);

    const r3 = await fetch(`${running.url}/api/file?path=../../Windows/win.ini`);
    expect(r3.status).toBe(403);
  });

  it('rejects oversized POST (>1MB), malformed JSON POST, disallowed HTTP methods, and untrusted Origins', async () => {
    const bigBody = JSON.stringify({ query: 'A'.repeat(1024 * 1024 + 500) });
    const bigRes = await rawHttpRequest(
      running.port,
      'POST',
      '/api/bundle',
      { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(bigBody)) },
      bigBody,
    );
    expect(bigRes.status).toBe(413);

    const badJson = await fetch(`${running.url}/api/bundle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    expect(badJson.status).toBe(400);

    const badMethod = await fetch(`${running.url}/api/overview`, { method: 'DELETE' });
    expect(badMethod.status).toBe(405);

    const evilOrigin = await fetch(`${running.url}/api/overview`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(evilOrigin.headers.get('access-control-allow-origin')).toBeNull();
    expect(evilOrigin.headers.get('x-content-type-options')).toBe('nosniff');
    expect(evilOrigin.headers.get('x-frame-options')).toBe('DENY');
  });

  it('ensures frontend bundle uses no innerHTML XSS sink and API preserves JSON content-type', async () => {
    const appJs = await (await fetch(`${running.url}/app.js`)).text();
    expect(appJs).not.toContain('innerHTML');

    const searchRes = await fetch(`${running.url}/api/search?q=evilTag`);
    expect(searchRes.headers.get('content-type')).toContain('application/json');
  });

  it('returns CLI usage exit code 2 cleanly on invalid flags or missing required args', async () => {
    expect(await runCli(['--no-such-flag'])).toBe(2);
    expect(await runCli(['unknown-subcommand', '--root', repoDir])).toBe(2);
    expect(await runCli(['search', '--root', repoDir])).toBe(2);
    expect(await runCli(['path', 'only-one', '--root', repoDir])).toBe(2);
    expect(await runCli(['audit', '--root', repoDir, '--format', 'xml'])).toBe(2);
  });
});
