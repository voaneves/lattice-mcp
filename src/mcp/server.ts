import fs from 'node:fs';
import { loadConfig } from '../core/config.js';
import { defaultLogger } from '../core/logger.js';
import { resolveSafePath, toRelativePosixPath } from '../core/security.js';
import type { LatticeConfig } from '../core/types.js';
import { buildDependencyGraph } from '../graph/graph-engine.js';
import { resolveRepositoryEdges } from '../graph/resolver.js';
import { indexRepository } from '../indexer/indexer.js';
import { parseDocument } from '../parsers/registry.js';
import { LatticeDatabase } from '../storage/database.js';
import { LatticeRepository } from '../storage/repository.js';
import { MCP_TOOLS, type McpToolContext } from './tools.js';
import {
  JSONRPC_ERRORS,
  makeErrorResponse,
  makeResultResponse,
  StdioJsonRpcTransport,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './transport.js';
import { validateToolArgs } from './validator.js';

const SUPPORTED_PROTOCOL_VERSION = '2025-03-26';

export interface McpPromptDefinition {
  name: string;
  description: string;
  arguments: Array<{ name: string; description: string; required: boolean }>;
}

const PROMPTS: McpPromptDefinition[] = [
  {
    name: 'review_impact',
    description: 'Guides safe code review by gathering blast radius and affected tests for a target module.',
    arguments: [{ name: 'target', description: 'File path or symbol name to review.', required: true }],
  },
  {
    name: 'refactor_cycle',
    description: 'Guides breaking a circular dependency cleanly using dependency inversion.',
    arguments: [{ name: 'filePath', description: 'Module participating in a cycle.', required: false }],
  },
  {
    name: 'onboard_repo',
    description: 'Generates an architectural onboarding brief from PageRank hubs and layer boundaries.',
    arguments: [],
  },
];

export class LatticeMcpServer {
  private readonly ctx: McpToolContext;
  private readonly toolMap = new Map(MCP_TOOLS.map((t) => [t.name, t]));
  private initialized = false;

  constructor(ctx: McpToolContext) {
    this.ctx = ctx;
  }

  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id ?? null;
    const isNotification = req.id === undefined;

    switch (req.method) {
      case 'initialize': {
        this.initialized = true;
        const clientVersion =
          typeof req.params?.protocolVersion === 'string'
            ? req.params.protocolVersion
            : SUPPORTED_PROTOCOL_VERSION;
        return makeResultResponse(id, {
          protocolVersion: clientVersion || SUPPORTED_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: 'lattice-mcp',
            version: '1.0.0',
          },
        });
      }

      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;

      case 'ping':
        return isNotification ? null : makeResultResponse(id, {});

      case 'tools/list':
        return makeResultResponse(id, {
          tools: MCP_TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        });

      case 'tools/call': {
        const params = req.params ?? {};
        const toolName = params.name;
        if (typeof toolName !== 'string' || !this.toolMap.has(toolName)) {
          return makeErrorResponse(
            id,
            JSONRPC_ERRORS.INVALID_PARAMS,
            `Unknown tool: ${String(toolName)}`,
          );
        }
        const tool = this.toolMap.get(toolName)!;
        const validated = validateToolArgs(tool.inputSchema, params.arguments);
        if (!validated.ok) {
          return makeErrorResponse(id, JSONRPC_ERRORS.INVALID_PARAMS, validated.error);
        }

        try {
          const data = tool.handler(validated.value, this.ctx);
          return makeResultResponse(id, {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            structuredContent: data,
          });
        } catch (err) {
          return makeResultResponse(id, {
            isError: true,
            content: [{ type: 'text', text: (err as Error).message }],
          });
        }
      }

      case 'resources/list': {
        const files = this.ctx.repo.getAllFiles().slice(0, 50);
        return makeResultResponse(id, {
          resources: [
            {
              uri: 'lattice://overview',
              name: 'Repository Overview',
              description: 'Indexed file, symbol, edge counts and language breakdown.',
              mimeType: 'application/json',
            },
            {
              uri: 'lattice://audit/latest',
              name: 'Latest Guardrails Audit',
              description: 'Most recent deterministic health score and diagnostics snapshot.',
              mimeType: 'application/json',
            },
            {
              uri: 'lattice://graph/summary',
              name: 'Dependency Graph Summary',
              description: 'Cycles and top PageRank architectural hubs.',
              mimeType: 'application/json',
            },
            ...files.map((f) => ({
              uri: `lattice://file/${f.path}`,
              name: f.path,
              description: `Source file (${f.language}, ${f.lineCount} lines)`,
              mimeType: 'text/plain',
            })),
          ],
        });
      }

      case 'resources/read': {
        const uri = req.params?.uri;
        if (typeof uri !== 'string' || !uri.startsWith('lattice://')) {
          return makeErrorResponse(id, JSONRPC_ERRORS.INVALID_PARAMS, 'Invalid resource URI.');
        }
        try {
          const content = this.readResource(uri);
          return makeResultResponse(id, { contents: [content] });
        } catch (err) {
          return makeErrorResponse(id, JSONRPC_ERRORS.INVALID_PARAMS, (err as Error).message);
        }
      }

      case 'prompts/list':
        return makeResultResponse(id, { prompts: PROMPTS });

      case 'prompts/get': {
        const name = req.params?.name;
        const prompt = PROMPTS.find((p) => p.name === name);
        if (!prompt) {
          return makeErrorResponse(
            id,
            JSONRPC_ERRORS.INVALID_PARAMS,
            `Unknown prompt: ${String(name)}`,
          );
        }
        const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
        return makeResultResponse(id, {
          description: prompt.description,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: renderPromptText(prompt.name, args),
              },
            },
          ],
        });
      }

      default:
        return isNotification
          ? null
          : makeErrorResponse(
              id,
              JSONRPC_ERRORS.METHOD_NOT_FOUND,
              `Method not found: ${req.method}`,
            );
    }
  }

  private readResource(uri: string): { uri: string; mimeType: string; text: string } {
    if (uri === 'lattice://overview') {
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(
          { rootDir: this.ctx.rootDir, initialized: this.initialized, stats: this.ctx.repo.getStats() },
          null,
          2,
        ),
      };
    }
    if (uri === 'lattice://audit/latest') {
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(this.ctx.repo.getLatestAuditSnapshot() ?? { message: 'No audit run yet.' }, null, 2),
      };
    }
    if (uri === 'lattice://graph/summary') {
      const graph = buildDependencyGraph(this.ctx.repo.getAllFiles(), this.ctx.repo.getAllEdges());
      const topHubs = [...graph.nodeInfo.values()]
        .sort((a, b) => b.pageRank - a.pageRank)
        .slice(0, 15);
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify({ cycles: graph.cycles, topHubs }, null, 2),
      };
    }
    if (uri.startsWith('lattice://file/')) {
      const rawRel = decodeURIComponent(uri.slice('lattice://file/'.length));
      const abs = resolveSafePath(this.ctx.rootDir, rawRel, { mustExist: true });
      const rel = toRelativePosixPath(this.ctx.rootDir, abs);
      const text = fs.readFileSync(abs, 'utf8');
      return {
        uri: `lattice://file/${rel}`,
        mimeType: 'text/plain',
        text,
      };
    }
    throw new Error(`Resource not found: ${uri}`);
  }
}

function renderPromptText(name: string, args: Record<string, unknown>): string {
  if (name === 'review_impact') {
    const target = typeof args.target === 'string' ? args.target : '<target>';
    return `Call \`lattice_impact\` on "${target}", inspect all directDependents and affectedTests, then call \`lattice_context_bundle\` for "${target}" before proposing edits.`;
  }
  if (name === 'refactor_cycle') {
    const fp = typeof args.filePath === 'string' ? ` focusing on "${args.filePath}"` : '';
    return `Call \`lattice_architecture_map\` to inspect circular dependencies${fp}, identify the minimal edge to invert into a lower-layer interface, and verify with \`lattice_audit\`.`;
  }
  return 'Call `lattice_status`, `lattice_architecture_map`, and `lattice_audit` to produce an architectural onboarding guide.';
}

export function runMcpStdioServer(
  rootDir: string,
  options: { autoIndex?: boolean; config?: LatticeConfig } = {},
): Promise<void> {
  // Redirect console.log to stderr so stray calls never corrupt stdout JSON-RPC
  console.log = (...args: unknown[]) => {
    process.stderr.write(`${args.map(String).join(' ')}\n`);
  };

  const config = options.config ?? loadConfig(rootDir);
  const dbFullPath = resolveSafePath(rootDir, config.dbPath, { mustExist: false });
  const db = new LatticeDatabase(dbFullPath);
  const repo = new LatticeRepository(db);

  if (options.autoIndex !== false && repo.getStats().totalFiles === 0) {
    indexRepository(rootDir, config, repo, { parser: parseDocument, logger: defaultLogger });
    resolveRepositoryEdges(rootDir, repo);
  }

  const server = new LatticeMcpServer({ rootDir, config, db, repo });
  const transport = new StdioJsonRpcTransport(process.stdin, process.stdout);

  return new Promise<void>((resolve) => {
    const shutdown = (): void => {
      transport.close();
      db.close();
      resolve();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    transport.start((req) => server.handleRequest(req), shutdown);
  });
}
