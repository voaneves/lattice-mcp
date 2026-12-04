import type { Readable, Writable } from 'node:stream';

export const JSONRPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

const MAX_FRAME_BYTES = 2 * 1024 * 1024; // 2 MiB

export function makeErrorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

export function makeResultResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

export function parseJsonRpcLine(line: string):
  | { kind: 'request'; request: JsonRpcRequest }
  | { kind: 'error'; response: JsonRpcResponse } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    return {
      kind: 'error',
      response: makeErrorResponse(null, JSONRPC_ERRORS.PARSE_ERROR, 'Parse error', {
        detail: (err as Error).message,
      }),
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      kind: 'error',
      response: makeErrorResponse(
        null,
        JSONRPC_ERRORS.INVALID_REQUEST,
        'Invalid Request: payload must be a JSON object',
      ),
    };
  }

  const obj = parsed as Record<string, unknown>;
  const id: JsonRpcId =
    typeof obj.id === 'string' || typeof obj.id === 'number' || obj.id === null
      ? obj.id
      : null;

  if (obj.jsonrpc !== '2.0' || typeof obj.method !== 'string' || obj.method.length === 0) {
    return {
      kind: 'error',
      response: makeErrorResponse(
        id,
        JSONRPC_ERRORS.INVALID_REQUEST,
        'Invalid Request: requires jsonrpc="2.0" and non-empty string method',
      ),
    };
  }

  if (
    obj.params !== undefined &&
    (typeof obj.params !== 'object' || obj.params === null || Array.isArray(obj.params))
  ) {
    return {
      kind: 'error',
      response: makeErrorResponse(
        id,
        JSONRPC_ERRORS.INVALID_PARAMS,
        'Invalid params: must be an object when provided',
      ),
    };
  }

  return {
    kind: 'request',
    request: {
      jsonrpc: '2.0',
      ...(obj.id !== undefined ? { id } : {}),
      method: obj.method,
      params: obj.params as Record<string, unknown> | undefined,
    },
  };
}

export class StdioJsonRpcTransport {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly maxBytes: number;
  private buffer = Buffer.alloc(0);
  private droppingOversized = false;
  private closed = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    input: Readable = process.stdin,
    output: Writable = process.stdout,
    maxBytes = MAX_FRAME_BYTES,
  ) {
    this.input = input;
    this.output = output;
    this.maxBytes = maxBytes;
  }

  send(response: JsonRpcResponse): void {
    if (this.closed) return;
    this.output.write(`${JSON.stringify(response)}\n`);
  }

  private enqueueSend(response: JsonRpcResponse): void {
    this.queue = this.queue
      .then(() => {
        this.send(response);
      })
      .catch(() => {});
  }

  start(
    onRequest: (req: JsonRpcRequest) => Promise<JsonRpcResponse | null>,
    onClose?: () => void,
  ): void {
    const processLine = (rawLine: string): void => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line.trim()) return;

      const parsed = parseJsonRpcLine(line);
      if (parsed.kind === 'error') {
        this.enqueueSend(parsed.response);
        return;
      }

      const req = parsed.request;
      this.queue = this.queue
        .then(async () => {
          try {
            const resp = await onRequest(req);
            if (resp && req.id !== undefined) {
              this.send(resp);
            }
          } catch (err) {
            if (req.id !== undefined) {
              this.send(
                makeErrorResponse(
                  req.id,
                  JSONRPC_ERRORS.INTERNAL_ERROR,
                  (err as Error).message || 'Internal error',
                ),
              );
            }
          }
        })
        .catch(() => {
          // Guard promise chain
        });
    };

    this.input.on('data', (chunk: Buffer | string) => {
      const bufChunk = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      let offset = 0;

      while (offset < bufChunk.length) {
        const nlIdx = bufChunk.indexOf(0x0a, offset); // '\n'
        if (nlIdx === -1) {
          if (this.droppingOversized) {
            return;
          }
          const remaining = bufChunk.subarray(offset);
          if (this.buffer.length + remaining.length > this.maxBytes) {
            this.buffer = Buffer.alloc(0);
            this.droppingOversized = true;
            this.enqueueSend(
              makeErrorResponse(
                null,
                JSONRPC_ERRORS.INVALID_REQUEST,
                `Frame exceeds maximum size of ${this.maxBytes} bytes`,
              ),
            );
            return;
          }
          this.buffer = Buffer.concat([this.buffer, remaining]);
          return;
        }

        const slice = bufChunk.subarray(offset, nlIdx);
        offset = nlIdx + 1;

        if (this.droppingOversized) {
          this.droppingOversized = false;
          this.buffer = Buffer.alloc(0);
          continue;
        }

        if (this.buffer.length + slice.length > this.maxBytes) {
          this.buffer = Buffer.alloc(0);
          this.enqueueSend(
            makeErrorResponse(
              null,
              JSONRPC_ERRORS.INVALID_REQUEST,
              `Frame exceeds maximum size of ${this.maxBytes} bytes`,
            ),
          );
          continue;
        }

        const fullLineBuf =
          this.buffer.length > 0 ? Buffer.concat([this.buffer, slice]) : slice;
        this.buffer = Buffer.alloc(0);
        processLine(fullLineBuf.toString('utf8'));
      }
    });

    this.input.on('end', () => {
      if (!this.droppingOversized && this.buffer.length > 0) {
        const tail = this.buffer.toString('utf8');
        this.buffer = Buffer.alloc(0);
        processLine(tail);
      }
      this.queue.finally(() => {
        this.closed = true;
        onClose?.();
      });
    });
  }

  close(): void {
    this.closed = true;
  }
}
