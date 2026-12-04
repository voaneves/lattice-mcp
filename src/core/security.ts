import fs from 'node:fs';
import path from 'node:path';

export interface SafePathOptions {
  mustExist?: boolean;
}

export function toPosixPath(inputPath: string): string {
  return inputPath.replace(/\\/g, '/');
}

export function normalizeCaseForPlatform(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const normRoot = normalizeCaseForPlatform(path.resolve(rootReal));
  const normCand = normalizeCaseForPlatform(path.resolve(candidateReal));
  if (normCand === normRoot) {
    return true;
  }
  const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCand.startsWith(rootWithSep);
}

/**
 * Resolves a user-supplied path strictly within `rootDir`.
 * Rejects null bytes, UNC paths, alternate drive letters, `..` traversal, and symlinks escaping `rootDir`.
 */
export function resolveSafePath(
  rootDir: string,
  targetPath: string,
  options: SafePathOptions = {},
): string {
  if (typeof targetPath !== 'string') {
    throw new Error('Path must be a string.');
  }
  if (targetPath.includes('\0')) {
    throw new Error('Path contains null byte.');
  }
  const trimmed = targetPath.trim();
  if (trimmed.length === 0) {
    throw new Error('Path must not be empty.');
  }
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new Error(`UNC/network path is not allowed: ${trimmed}`);
  }
  if (/^[a-zA-Z]:/.test(trimmed)) {
    if (process.platform !== 'win32') {
      throw new Error(`Windows drive path is not allowed on POSIX: ${trimmed}`);
    }
    // Only allow explicit drive path if it strictly resolves inside rootDir after realpath check;
    // reject relative-drive quirks like D:foo immediately.
    if (!/^[a-zA-Z]:[\\/]/.test(trimmed)) {
      throw new Error(`Invalid drive-relative path: ${trimmed}`);
    }
  }

  const normalized = toPosixPath(trimmed);

  const rootResolved = path.resolve(rootDir);
  if (!fs.existsSync(rootResolved)) {
    throw new Error(`Repository root does not exist: ${rootResolved}`);
  }
  const rootReal = fs.realpathSync(rootResolved);

  const candidate = path.isAbsolute(normalized)
    ? path.resolve(normalized)
    : path.resolve(rootReal, normalized);

  if (!isInsideRoot(rootReal, candidate)) {
    throw new Error(`Path escapes repository root: ${targetPath}`);
  }

  if (fs.existsSync(candidate)) {
    const candidateReal = fs.realpathSync(candidate);
    if (!isInsideRoot(rootReal, candidateReal)) {
      throw new Error(`Symlink/junction escapes repository root: ${targetPath}`);
    }
    return candidateReal;
  }

  if (options.mustExist) {
    throw new Error(`Path does not exist: ${targetPath}`);
  }

  // Walk up to the nearest existing ancestor and verify its realpath is inside rootReal
  let probe = path.dirname(candidate);
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      throw new Error(`Unable to verify ancestor path inside root: ${targetPath}`);
    }
    probe = parent;
  }
  const ancestorReal = fs.realpathSync(probe);
  if (!isInsideRoot(rootReal, ancestorReal)) {
    throw new Error(`Ancestor realpath escapes repository root: ${targetPath}`);
  }

  return candidate;
}

export function toRelativePosixPath(rootDir: string, absolutePath: string): string {
  const rootReal = fs.realpathSync(path.resolve(rootDir));
  const absResolved = fs.existsSync(absolutePath)
    ? fs.realpathSync(absolutePath)
    : path.resolve(absolutePath);
  const rel = path.relative(rootReal, absResolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path is outside repository root: ${absolutePath}`);
  }
  return toPosixPath(rel);
}

/**
 * Checks whether a buffer looks like binary content (contains NUL byte or high non-text control density).
 */
export function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  if (sampleLen === 0) {
    return false;
  }
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const byte = buf[i]!;
    if (byte === 0) {
      return true;
    }
    // Control chars other than \t (9), \n (10), \r (13), \f (12)
    if (byte < 7 || (byte > 13 && byte < 32 && byte !== 27)) {
      suspicious++;
    }
  }
  return suspicious / sampleLen > 0.15;
}

export function checkFileSize(sizeBytes: number, maxFileSizeBytes: number): boolean {
  return Number.isFinite(sizeBytes) && sizeBytes >= 0 && sizeBytes <= maxFileSizeBytes;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Guards against catastrophic backtracking glob strings before compilation.
 */
export function isSafePattern(pattern: string): boolean {
  if (pattern.length > 300) {
    return false;
  }
  // Reject pathological repeated wildcards like ******** or *a*a*a*a*a*a*
  if (/\*{3,}/.test(pattern)) {
    return false;
  }
  const starCount = (pattern.match(/\*/g) ?? []).length;
  if (starCount > 10) {
    return false;
  }
  return true;
}

/**
 * Linear-time wildcard glob matcher supporting `**`, `*`, and `?` over POSIX paths.
 * Avoids regex compilation entirely so ReDoS is structurally impossible.
 */
export function matchGlob(glob: string, targetPath: string): boolean {
  const normGlob = toPosixPath(glob.trim()).replace(/^\.\//, '');
  const normTarget = toPosixPath(targetPath.trim()).replace(/^\.\//, '');
  if (!normGlob || !isSafePattern(normGlob)) {
    return false;
  }
  const gSegs = normGlob.split('/').filter((s) => s.length > 0);
  const tSegs = normTarget.split('/').filter((s) => s.length > 0);
  return matchSegments(gSegs, 0, tSegs, 0);
}

function matchSegmentWildcard(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === '*') {
      starIdx = p;
      matchIdx = t;
      p++;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx++;
      t = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') {
    p++;
  }
  return p === pattern.length;
}

function matchSegments(g: string[], gi: number, t: string[], ti: number): boolean {
  let gIdx = gi;
  let tIdx = ti;
  let starG = -1;
  let starT = 0;

  while (tIdx < t.length) {
    if (gIdx < g.length && g[gIdx] === '**') {
      starG = gIdx;
      starT = tIdx;
      gIdx++;
    } else if (gIdx < g.length && matchSegmentWildcard(g[gIdx]!, t[tIdx]!)) {
      gIdx++;
      tIdx++;
    } else if (starG !== -1) {
      gIdx = starG + 1;
      starT++;
      tIdx = starT;
    } else {
      return false;
    }
  }
  while (gIdx < g.length && g[gIdx] === '**') {
    gIdx++;
  }
  return gIdx === g.length;
}
