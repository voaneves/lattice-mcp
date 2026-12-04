import fs from 'node:fs';
import path from 'node:path';
import { toPosixPath } from '../core/security.js';
import type { EdgeRecord, FileRecord } from '../core/types.js';
import type { LatticeRepository } from '../storage/repository.js';

export interface TsConfigAliases {
  baseUrl: string;
  paths: Array<{ prefix: string; suffix: string; targets: string[] }>;
}

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

export function loadTsConfigAliases(rootDir: string): TsConfigAliases {
  const tsconfigPath = path.join(rootDir, 'tsconfig.json');
  if (!fs.existsSync(tsconfigPath)) {
    return { baseUrl: '.', paths: [] };
  }
  try {
    const raw = fs.readFileSync(tsconfigPath, 'utf8');
    // Strip simple /* */ or // comments cautiously only outside strings if needed; fallback on JSON.parse
    const parsed = JSON.parse(raw) as {
      compilerOptions?: {
        baseUrl?: string;
        paths?: Record<string, string[]>;
      };
    };
    const co = parsed.compilerOptions ?? {};
    const baseUrl = typeof co.baseUrl === 'string' ? toPosixPath(co.baseUrl).replace(/^\.\//, '') : '.';
    const paths: TsConfigAliases['paths'] = [];
    if (co.paths && typeof co.paths === 'object') {
      for (const [pattern, targets] of Object.entries(co.paths)) {
        if (!Array.isArray(targets)) continue;
        const starIdx = pattern.indexOf('*');
        if (starIdx === -1) {
          paths.push({ prefix: pattern, suffix: '', targets });
        } else {
          paths.push({
            prefix: pattern.slice(0, starIdx),
            suffix: pattern.slice(starIdx + 1),
            targets,
          });
        }
      }
    }
    return { baseUrl, paths };
  } catch {
    return { baseUrl: '.', paths: [] };
  }
}

function probeTsCandidate(candidatePosix: string, fileSet: Set<string>): string | null {
  const clean = candidatePosix.replace(/^\.\//, '').replace(/\/+$/, '');
  if (fileSet.has(clean)) {
    return clean;
  }

  // NodeNext ESM remapping: ./foo.js -> ./foo.ts or ./foo.tsx; ./foo.mjs -> ./foo.mts
  const ext = path.posix.extname(clean).toLowerCase();
  if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    const stem = clean.slice(0, -ext.length);
    const candidates =
      ext === '.js'
        ? [`${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.jsx`]
        : ext === '.jsx'
          ? [`${stem}.tsx`, `${stem}.jsx`]
          : ext === '.mjs'
            ? [`${stem}.mts`, `${stem}.mjs`]
            : [`${stem}.cts`, `${stem}.cjs`];
    for (const c of candidates) {
      if (fileSet.has(c)) return c;
    }
  }

  for (const probeExt of TS_EXTENSIONS) {
    if (fileSet.has(`${clean}${probeExt}`)) {
      return `${clean}${probeExt}`;
    }
  }
  for (const idxExt of ['.ts', '.tsx', '.js', '.jsx']) {
    const idxCandidate = clean ? `${clean}/index${idxExt}` : `index${idxExt}`;
    if (fileSet.has(idxCandidate)) {
      return idxCandidate;
    }
  }
  return null;
}

function resolveTsImport(
  sourceFile: string,
  specifier: string,
  fileSet: Set<string>,
  aliases: TsConfigAliases,
): string | null {
  if (!specifier) return null;

  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..') {
    const baseDir = path.posix.dirname(sourceFile);
    const joined = toPosixPath(path.posix.normalize(path.posix.join(baseDir, specifier)));
    if (joined.startsWith('..')) return null;
    return probeTsCandidate(joined, fileSet);
  }

  // Check tsconfig paths aliases
  for (const rule of aliases.paths) {
    if (specifier.startsWith(rule.prefix) && specifier.endsWith(rule.suffix)) {
      const wildcardMatch = specifier.slice(
        rule.prefix.length,
        specifier.length - rule.suffix.length,
      );
      for (const t of rule.targets) {
        const replaced = t.includes('*') ? t.replace('*', wildcardMatch) : t;
        const basePrefix = aliases.baseUrl === '.' ? '' : `${aliases.baseUrl}/`;
        const joined = path.posix.normalize(`${basePrefix}${toPosixPath(replaced)}`);
        const found = probeTsCandidate(joined, fileSet);
        if (found) return found;
      }
    }
  }

  // Check baseUrl direct resolution if baseUrl != '.'
  if (aliases.baseUrl && aliases.baseUrl !== '.') {
    const joined = path.posix.normalize(`${aliases.baseUrl}/${toPosixPath(specifier)}`);
    const found = probeTsCandidate(joined, fileSet);
    if (found) return found;
  }

  return null;
}

function resolvePythonImport(
  sourceFile: string,
  specifier: string,
  fileSet: Set<string>,
): string | null {
  if (!specifier) return null;
  if (specifier.startsWith('.')) {
    let dots = 0;
    while (dots < specifier.length && specifier[dots] === '.') {
      dots++;
    }
    const rest = specifier.slice(dots).replace(/\./g, '/');
    let baseDir = path.posix.dirname(sourceFile);
    for (let i = 1; i < dots; i++) {
      baseDir = path.posix.dirname(baseDir);
    }
    const targetStem = rest
      ? baseDir === '.'
        ? rest
        : path.posix.normalize(path.posix.join(baseDir, rest))
      : baseDir;
    if (fileSet.has(`${targetStem}.py`)) return `${targetStem}.py`;
    if (fileSet.has(`${targetStem}/__init__.py`)) return `${targetStem}/__init__.py`;
    return null;
  }

  const modPath = specifier.replace(/\./g, '/');
  if (fileSet.has(`${modPath}.py`)) return `${modPath}.py`;
  if (fileSet.has(`${modPath}/__init__.py`)) return `${modPath}/__init__.py`;
  return null;
}

/**
 * Resolves all import/reexport/doc_link edges against indexed repository files and updates SQLite in one transaction.
 */
export function resolveRepositoryEdges(rootDir: string, repo: LatticeRepository): number {
  const files = repo.getAllFiles();
  const fileMap = new Map<string, FileRecord>(files.map((f) => [f.path, f]));
  const fileSet = new Set(fileMap.keys());
  const aliases = loadTsConfigAliases(rootDir);
  const edges = repo.getAllEdges();
  const updates: Array<{ id: number; targetFile: string | null }> = [];

  for (const edge of edges) {
    if (edge.id === undefined) continue;
    let resolved: string | null = edge.targetFile;

    if (edge.kind === 'imports' || edge.kind === 'reexports') {
      const srcFile = fileMap.get(edge.sourceFile);
      if (srcFile?.language === 'python') {
        resolved = resolvePythonImport(edge.sourceFile, edge.targetRaw, fileSet);
      } else {
        resolved = resolveTsImport(edge.sourceFile, edge.targetRaw, fileSet, aliases);
      }
    } else if (edge.kind === 'doc_link') {
      const cleanRaw = edge.targetRaw.split('#')[0]!.split('?')[0]!;
      const fromDocDir = path.posix.normalize(
        path.posix.join(path.posix.dirname(edge.sourceFile), cleanRaw),
      );
      const fromRoot = path.posix.normalize(cleanRaw.replace(/^\.\//, ''));
      if (fileSet.has(fromDocDir)) {
        resolved = fromDocDir;
      } else if (fileSet.has(fromRoot)) {
        resolved = fromRoot;
      } else {
        resolved = null;
      }
    } else {
      continue;
    }

    if (resolved !== edge.targetFile) {
      updates.push({ id: edge.id, targetFile: resolved });
    }
  }

  repo.updateEdgeTargets(updates);
  return updates.length;
}

function resolveEdgeTargetPreview(
  edge: EdgeRecord,
  fileSet: Set<string>,
  aliases: TsConfigAliases,
  isPython = false,
): string | null {
  if (isPython) {
    return resolvePythonImport(edge.sourceFile, edge.targetRaw, fileSet);
  }
  return resolveTsImport(edge.sourceFile, edge.targetRaw, fileSet, aliases);
}
