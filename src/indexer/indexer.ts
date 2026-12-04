import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  IndexStats,
  Language,
  LatticeConfig,
  ParsedDocument,
} from '../core/types.js';
import { IgnoreMatcher } from '../core/ignore.js';
import { defaultLogger, type Logger } from '../core/logger.js';
import {
  checkFileSize,
  isBinaryBuffer,
  matchGlob,
  resolveSafePath,
  toPosixPath,
} from '../core/security.js';
import type { LatticeRepository } from '../storage/repository.js';

export type DocumentParserFn = (
  relPath: string,
  content: string,
  config: LatticeConfig,
) => ParsedDocument | null;

export interface IndexOptions {
  force?: boolean;
  logger?: Logger;
  parser?: DocumentParserFn;
}

const FALLBACK_EXTENSIONS: Record<string, Language> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.json': 'json',
};

function defaultFallbackParser(
  relPath: string,
  content: string,
): ParsedDocument | null {
  const ext = path.extname(relPath).toLowerCase();
  const language = FALLBACK_EXTENSIONS[ext];
  if (!language) return null;
  const lineCount = content === '' ? 0 : content.split(/\r?\n/).length;
  return {
    language,
    lineCount,
    symbols: [],
    edges: [],
    chunks: [],
  };
}

function walkRepositoryFiles(
  rootReal: string,
  ignore: IgnoreMatcher,
  config: LatticeConfig,
): string[] {
  const results: string[] = [];
  const stack: string[] = [rootReal];
  const visitedDirs = new Set<string>();

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      continue;
    }
    const normKey = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
    if (visitedDirs.has(normKey)) {
      continue;
    }
    visitedDirs.add(normKey);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPosix = toPosixPath(path.relative(rootReal, fullPath));
      if (!relPosix || relPosix.startsWith('..')) {
        continue;
      }

      if (entry.isDirectory()) {
        if (!ignore.shouldIgnore(relPosix, true)) {
          stack.push(fullPath);
        }
        continue;
      }

      if (entry.isSymbolicLink()) {
        // Ensure symlink stays inside rootReal via resolveSafePath
        try {
          const resolved = resolveSafePath(rootReal, relPosix, { mustExist: true });
          const st = fs.statSync(resolved);
          if (st.isDirectory()) {
            if (!ignore.shouldIgnore(relPosix, true)) {
              stack.push(resolved);
            }
            continue;
          }
        } catch {
          continue;
        }
      }

      if (ignore.shouldIgnore(relPosix, false)) {
        continue;
      }

      const included =
        config.include.length === 0 ||
        config.include.some((glob) => matchGlob(glob, relPosix));
      if (included) {
        results.push(relPosix);
      }
    }
  }

  results.sort();
  return results;
}

/**
 * Runs a full or incremental SHA-256 index over `rootDir`.
 */
export function indexRepository(
  rootDir: string,
  config: LatticeConfig,
  repo: LatticeRepository,
  options: IndexOptions = {},
): IndexStats {
  const startMs = performance.now();
  const logger = options.logger ?? defaultLogger;
  const parseDoc = options.parser ?? defaultFallbackParser;
  const rootReal = fs.realpathSync(path.resolve(rootDir));
  const ignore = new IgnoreMatcher(rootReal, config.exclude);

  const discovered = walkRepositoryFiles(rootReal, ignore, config);
  const discoveredSet = new Set(discovered);

  const existingFiles = new Map(repo.getAllFiles().map((f) => [f.path, f]));
  const stats: IndexStats = {
    totalScanned: discovered.length,
    indexed: 0,
    skipped: 0,
    removed: 0,
    errors: [],
    durationMs: 0,
  };

  for (const existingPath of existingFiles.keys()) {
    if (!discoveredSet.has(existingPath)) {
      if (repo.deleteFileByPath(existingPath)) {
        stats.removed++;
      }
    }
  }

  for (const relPath of discovered) {
    let absPath: string;
    try {
      absPath = resolveSafePath(rootReal, relPath, { mustExist: true });
    } catch (err) {
      stats.errors.push({ filePath: relPath, message: (err as Error).message });
      continue;
    }

    let stat: fs.Stats;
    let buf: Buffer;
    try {
      stat = fs.statSync(absPath);
      if (!checkFileSize(stat.size, config.maxFileSizeBytes)) {
        logger.warn(`Skipping oversized file (${stat.size} bytes): ${relPath}`);
        stats.skipped++;
        continue;
      }
      buf = fs.readFileSync(absPath);
    } catch (err) {
      stats.errors.push({ filePath: relPath, message: (err as Error).message });
      continue;
    }

    if (isBinaryBuffer(buf)) {
      logger.debug(`Skipping binary file: ${relPath}`);
      stats.skipped++;
      continue;
    }

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const prev = existingFiles.get(relPath);
    if (!options.force && prev && prev.sha256 === sha256) {
      stats.skipped++;
      continue;
    }

    const content = buf.toString('utf8');
    let parsed: ParsedDocument | null = null;
    try {
      parsed = parseDoc(relPath, content, config);
    } catch (err) {
      stats.errors.push({ filePath: relPath, message: (err as Error).message });
      continue;
    }

    if (!parsed) {
      stats.skipped++;
      continue;
    }

    repo.upsertFileBundle(
      {
        path: relPath,
        language: parsed.language,
        sha256,
        sizeBytes: stat.size,
        lineCount: parsed.lineCount,
        mtimeMs: stat.mtimeMs,
        indexedAt: new Date().toISOString(),
      },
      parsed.symbols,
      parsed.edges,
      parsed.chunks,
    );
    stats.indexed++;
  }

  stats.durationMs = Math.round(performance.now() - startMs);
  return stats;
}
