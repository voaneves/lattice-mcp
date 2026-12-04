import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSafePath } from '../core/security.js';
import { handleApiRequest, type ApiContext } from './api-routes.js';

const MAX_POST_BYTES = 1024 * 1024; // 1 MiB

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function resolveDefaultWebDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const distCandidate = path.resolve(here, '..', 'web');
  if (fs.existsSync(path.join(distCandidate, 'app.js'))) {
    return distCandidate;
  }
  const repoDistWeb = path.resolve(here, '..', '..', 'dist', 'web');
  if (fs.existsSync(path.join(repoDistWeb, 'app.js'))) {
    return repoDistWeb;
  }
  return path.resolve(here, '..', '..', 'src', 'web');
}

function isLocalhostOrigin(origin: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin);
}

function applySecurityHeaders(res: http.ServerResponse, req: http.IncomingMessage): void {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');

  const origin = req.headers.origin;
  if (typeof origin === 'string' && isLocalhostOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_POST_BYTES) {
        settled = true;
        req.resume();
        reject(Object.assign(new Error('Request body exceeds 1 MiB limit.'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('JSON body must be an object.'), { statusCode: 400 }));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(Object.assign(new Error('Malformed JSON request body.'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(Object.assign(err, { statusCode: 400 }));
      }
    });
  });
}

export interface LatticeHttpServerOptions {
  host?: string;
  port?: number;
  webDir?: string;
}

export interface RunningHttpServer {
  server: http.Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

export function startHttpServer(
  ctx: ApiContext,
  options: LatticeHttpServerOptions = {},
): Promise<RunningHttpServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4173;
  const webDir = options.webDir ?? resolveDefaultWebDir();

  const server = http.createServer(async (req, res) => {
    applySecurityHeaders(res, req);
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    let urlObj: URL;
    try {
      urlObj = new URL(req.url ?? '/', `http://${host}`);
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Invalid URL' }));
      return;
    }

    const pathname = urlObj.pathname;

    if (pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'POST') {
        res.statusCode = 405;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: `Method ${method} not allowed` }));
        return;
      }

      let bodyObj: Record<string, unknown> | null = null;
      if (method === 'POST') {
        try {
          bodyObj = await readJsonBody(req);
        } catch (err) {
          const code = (err as { statusCode?: number }).statusCode ?? 400;
          res.statusCode = code;
          if (code === 413) {
            res.setHeader('Connection', 'close');
          }
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ error: (err as Error).message }));
          return;
        }
      }

      const result = handleApiRequest(method, pathname, urlObj.searchParams, bodyObj, ctx);
      res.statusCode = result.status;
      res.setHeader('Content-Type', result.contentType ?? 'application/json; charset=utf-8');
      res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body));
      return;
    }

    // Static assets (GET/HEAD only, strictly jailed inside webDir)
    if (method !== 'GET' && method !== 'HEAD') {
      res.statusCode = 405;
      res.end('Method Not Allowed');
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }

    const relAsset = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    if (relAsset.includes('..') || relAsset.includes('\0')) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }

    try {
      const absFile = resolveSafePath(webDir, relAsset, { mustExist: true });
      const st = fs.statSync(absFile);
      if (!st.isFile()) {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      const ext = path.extname(absFile).toLowerCase();
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
      if (method === 'HEAD') {
        res.end();
        return;
      }
      res.end(fs.readFileSync(absFile));
    } catch (err) {
      const msg = (err as Error).message;
      res.statusCode = msg.includes('escapes') || msg.includes('UNC') ? 403 : 404;
      res.end(res.statusCode === 403 ? 'Forbidden' : 'Not Found');
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        server,
        port: boundPort,
        url: `http://${host}:${boundPort}`,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((e) => (e ? rejClose(e) : resClose()));
          }),
      });
    });
  });
}
