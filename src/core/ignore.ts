import fs from 'node:fs';
import path from 'node:path';
import { matchGlob, toPosixPath, isSafePattern } from './security.js';

const ALWAYS_IGNORED_DIRS = new Set([
  '.git',
  '.lattice',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
]);

export class IgnoreMatcher {
  private readonly globs: string[];

  constructor(rootDir: string, configExcludes: string[] = []) {
    const patterns: string[] = [...configExcludes];
    for (const ignoreFile of ['.gitignore', '.latticeignore']) {
      const fullPath = path.join(rootDir, ignoreFile);
      if (fs.existsSync(fullPath)) {
        const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#') || line.startsWith('!')) {
            continue;
          }
          const normalized = normalizeGitignoreLine(line);
          if (normalized && isSafePattern(normalized)) {
            patterns.push(normalized);
          }
        }
      }
    }
    this.globs = patterns;
  }

  shouldIgnore(relPosixPath: string, isDirectory = false): boolean {
    const clean = toPosixPath(relPosixPath).replace(/^\/+/, '');
    if (!clean) {
      return false;
    }
    const parts = clean.split('/');
    for (const part of parts) {
      if (ALWAYS_IGNORED_DIRS.has(part)) {
        return true;
      }
    }
    for (const glob of this.globs) {
      if (matchGlob(glob, clean)) {
        return true;
      }
      if (isDirectory && matchGlob(glob, `${clean}/x`)) {
        return true;
      }
    }
    return false;
  }
}

function normalizeGitignoreLine(line: string): string {
  let pat = toPosixPath(line).replace(/^\/+/, '');
  if (pat.endsWith('/')) {
    pat = `${pat}**`;
  }
  if (!pat.includes('/')) {
    return `**/${pat}`;
  }
  return pat;
}
