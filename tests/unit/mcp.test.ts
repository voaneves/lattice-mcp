import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { loadConfig } from '../../src/core/config.js';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { indexRepository } from '../../src/indexer/indexer.js';
import { parseDocument } from '../../src/parsers/registry.js';
import { resolveRepositoryEdges } from '../../src/graph/resolver.js';
import { LatticeMcpServer } from '../../src/mcp/server.js';
import { StdioJsonRpcTransport } from '../../src/mcp/transport.js';

describe('Phase 6: MCP Server (10 Tools, 4 Resources, 3 Prompts & Stdio E2E)', () => {
  let repoDir: string;
  let db: LatticeDatabase;
  let repo: LatticeRepository;
  let server: LatticeMcpServer;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-mcp-test-'));
    fs.cpSync(path.resolve('tests/fixtures/sample-repo'), repoDir, { recursive: true });
    const config = loadConfig(repoDir);
    db = new LatticeDatabase(path.join(repoDir, config.dbPath));
    repo = new LatticeRepository(db);
    indexRepository(repoDir, config, repo, { parser: parseDocument });
    resolveRepositoryEdges(repoDir, repo);
    server = new LatticeMcpServer({ rootDir: repoDir, config, db, repo });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('handles initialize, ping, tools/list, and all 10 MCP tools', async () => {
    const init = await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    expect((init!.result as { serverInfo: { name: string } }).serverInfo.name).toBe('lattice-mcp');

    const ping = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(ping!.result).toEqual({});

    const list = await server.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const tools = (list!.result as { tools: Array<{ name: string }> }).tools;
    expect(tools).toHaveLength(10);

    const calls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'lattice_status', args: {} },
      { name: 'lattice_reindex', args: { force: false } },
      { name: 'lattice_search', args: { query: 'computeRiskWeight', limit: 5 } },
      { name: 'lattice_symbol', args: { name: 'ImpactService' } },
      { name: 'lattice_impact', args: { target: 'src/core/math.ts', maxDepth: 4 } },
      { name: 'lattice_path', args: { from: 'src/services/impact-service.ts', to: 'src/core/math.ts' } },
      { name: 'lattice_context_bundle', args: { query: 'ImpactService', maxTokens: 1200 } },
      { name: 'lattice_audit', args: { format: 'json' } },
      { name: 'lattice_file_outline', args: { path: 'src/core/math.ts' } },
      { name: 'lattice_architecture_map', args: { topN: 5 } },
    ];

    let reqId = 10;
    for (const c of calls) {
      const res = await server.handleRequest({
        jsonrpc: '2.0',
        id: reqId++,
        method: 'tools/call',
        params: { name: c.name, arguments: c.args },
      });
      expect(res!.error).toBeUndefined();
      const body = res!.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(body.isError).not.toBe(true);
      expect(() => JSON.parse(body.content[0]!.text)).not.toThrow();
    }
  });

  it('serves all 4 resource types and all 3 prompts', async () => {
    const rList = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'resources/list' });
    const resources = (rList!.result as { resources: Array<{ uri: string }> }).resources;
    expect(resources.some((r) => r.uri === 'lattice://overview')).toBe(true);

    for (const uri of [
      'lattice://overview',
      'lattice://audit/latest',
      'lattice://graph/summary',
      'lattice://file/src/core/math.ts',
    ]) {
      const rRead = await server.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri },
      });
      expect(rRead!.error).toBeUndefined();
    }

    const pList = await server.handleRequest({ jsonrpc: '2.0', id: 3, method: 'prompts/list' });
    const prompts = (pList!.result as { prompts: Array<{ name: string }> }).prompts;
    expect(prompts).toHaveLength(3);

    for (const name of ['review_impact', 'refactor_cycle', 'onboard_repo']) {
      const pGet = await server.handleRequest({
        jsonrpc: '2.0',
        id: 4,
        method: 'prompts/get',
        params: { name, arguments: { target: 'src/core/math.ts' } },
      });
      expect(pGet!.error).toBeUndefined();
    }
  });

  it('handles \\r\\n and \\n JSON-RPC framing over stream transport', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on('data', (d: Buffer) => {
      lines.push(d.toString('utf8'));
    });

    const transport = new StdioJsonRpcTransport(input, output);
    const done = new Promise<void>((resolve) => {
      transport.start((req) => server.handleRequest(req), resolve);
    });

    input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\r\n');
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    input.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
    input.end();

    await done;
    const combined = lines.join('').trim().split('\n').map((l) => JSON.parse(l) as { id: number });
    expect(combined.map((m) => m.id)).toEqual([1, 2]);
  });

  it('completes real child_process stdio JSON-RPC handshake if dist/mcp/server.js is compiled', async () => {
    const distServer = path.resolve('dist/mcp/server.js');
    if (!fs.existsSync(distServer)) {
      return;
    }

    const script = `import { runMcpStdioServer } from ${JSON.stringify(new URL(`file:///${distServer.replace(/\\/g, '/')}`).href)}; await runMcpStdioServer(${JSON.stringify(repoDir)});`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    child.stdout.on('data', (d: Buffer) => {
      stdoutBuf += d.toString('utf8');
    });

    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}\n');
    child.stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"lattice_status","arguments":{}}}\n');
    child.stdin.end();

    const code = await new Promise<number | null>((resolve) => {
      child.on('close', resolve);
    });

    expect(code).toBe(0);
    const parsedLines = stdoutBuf.trim().split('\n').map((l) => JSON.parse(l) as { jsonrpc: string; id: number });
    expect(parsedLines).toHaveLength(2);
    expect(parsedLines[0]!.id).toBe(1);
    expect(parsedLines[1]!.id).toBe(2);
  });
});
