import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { loadConfig } from '../../src/core/config.js';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { indexRepository } from '../../src/indexer/indexer.js';
import { parseDocument } from '../../src/parsers/registry.js';
import { LatticeMcpServer } from '../../src/mcp/server.js';
import { JSONRPC_ERRORS, StdioJsonRpcTransport } from '../../src/mcp/transport.js';

describe('Phase 6 Adversarial: Malformed JSON, Path Traversal, Oversized Frames & Stdout Purity', () => {
  let repoDir: string;
  let db: LatticeDatabase;
  let repo: LatticeRepository;
  let server: LatticeMcpServer;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-adv-p6-'));
    fs.cpSync(path.resolve('tests/fixtures/sample-repo'), repoDir, { recursive: true });
    const config = loadConfig(repoDir);
    db = new LatticeDatabase(':memory:');
    repo = new LatticeRepository(db);
    indexRepository(repoDir, config, repo, { parser: parseDocument });
    server = new LatticeMcpServer({ rootDir: repoDir, config, db, repo });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('rejects malformed frames, non-object JSON, unknown methods/tools, and invalid argument types cleanly', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (d: Buffer) => chunks.push(d.toString('utf8')));

    const transport = new StdioJsonRpcTransport(input, output, 4096);
    const done = new Promise<void>((resolve) => {
      transport.start((req) => server.handleRequest(req), resolve);
    });

    input.write('{broken json\n');
    input.write('\n\n');
    input.write('123\n');
    input.write('[]\n');
    input.write('{"id":1,"method":"ping"}\n'); // missing jsonrpc: "2.0"
    input.write('{"jsonrpc":"2.0","id":2,"method":"no/suchMethod"}\n');
    input.write('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"evil_tool"}}\n');
    input.write('{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"lattice_context_bundle","arguments":{"query":"x","maxTokens":"DROP"}}}\n');
    input.write('{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"lattice_search","arguments":{"query":"x","limit":-999}}}\n');
    // Oversized > 4096 bytes frame
    input.write(`{"jsonrpc":"2.0","id":6,"method":"ping","params":{"pad":"${'A'.repeat(6000)}"}}\n`);
    // Valid trailing request proves stream recovers cleanly after oversized frame
    input.write('{"jsonrpc":"2.0","id":7,"method":"ping"}\n');
    input.end();

    await done;
    const rawLines = chunks.join('').trim().split('\n');
    const responses = rawLines.map((l) => JSON.parse(l) as { jsonrpc: string; id: number | null; error?: { code: number }; result?: unknown });

    expect(responses.every((r) => r.jsonrpc === '2.0')).toBe(true);
    expect(responses[0]!.error!.code).toBe(JSONRPC_ERRORS.PARSE_ERROR);
    expect(responses[1]!.error!.code).toBe(JSONRPC_ERRORS.INVALID_REQUEST);
    expect(responses[2]!.error!.code).toBe(JSONRPC_ERRORS.INVALID_REQUEST);
    expect(responses[3]!.error!.code).toBe(JSONRPC_ERRORS.INVALID_REQUEST);
    expect(responses[4]!.error!.code).toBe(JSONRPC_ERRORS.METHOD_NOT_FOUND);
    expect(responses[5]!.error!.code).toBe(JSONRPC_ERRORS.INVALID_PARAMS);
    expect(responses[6]!.error!.code).toBe(JSONRPC_ERRORS.INVALID_PARAMS);
    expect(responses[7]!.error!.code).toBe(JSONRPC_ERRORS.INVALID_PARAMS);
    expect(responses[8]!.error!.code).toBe(JSONRPC_ERRORS.INVALID_REQUEST);
    expect(responses[9]!.id).toBe(7);
    expect(responses[9]!.result).toEqual({});
  });

  it('blocks path traversal attempts in lattice_file_outline and resources/read', async () => {
    const outlineAttack = await server.handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'lattice_file_outline',
        arguments: { path: '../../Windows/win.ini' },
      },
    });
    const resObj = outlineAttack!.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(resObj.isError).toBe(true);
    expect(resObj.content[0]!.text).toContain('escapes repository root');

    const uriAttack = await server.handleRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'resources/read',
      params: { uri: 'lattice://file/../../package.json' },
    });
    expect(uriAttack!.error).toBeDefined();
    expect(uriAttack!.error!.message).toContain('escapes repository root');
  });

  it('handles burst of 50 sequential JSON-RPC requests maintaining pure JSON-RPC framing', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (d: Buffer) => chunks.push(d.toString('utf8')));

    const transport = new StdioJsonRpcTransport(input, output);
    const done = new Promise<void>((resolve) => {
      transport.start((req) => server.handleRequest(req), resolve);
    });

    for (let i = 1; i <= 50; i++) {
      input.write(JSON.stringify({
        jsonrpc: '2.0',
        id: i,
        method: 'tools/call',
        params: { name: 'lattice_search', arguments: { query: 'compute', limit: 3 } },
      }) + '\n');
    }
    input.end();

    await done;
    const lines = chunks.join('').trim().split('\n');
    expect(lines).toHaveLength(50);
    const parsed = lines.map((l) => JSON.parse(l) as { id: number; error?: unknown });
    expect(parsed.map((p) => p.id)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(parsed.every((p) => !p.error)).toBe(true);
  });
});
