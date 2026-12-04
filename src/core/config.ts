import fs from 'node:fs';
import path from 'node:path';
import type { LatticeConfig, LayerRuleConfig } from './types.js';
import { resolveSafePath, isSafePattern } from './security.js';

export const DEFAULT_CONFIG: LatticeConfig = {
  dbPath: '.lattice/index.sqlite',
  include: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx', '**/*.mjs', '**/*.cjs', '**/*.py', '**/*.md', '**/*.json'],
  exclude: [
    '**/node_modules/**',
    '**/.git/**',
    '**/.lattice/**',
    '**/dist/**',
    '**/build/**',
    '**/coverage/**',
    '**/__pycache__/**',
    '**/.venv/**',
    '**/venv/**',
    '**/package-lock.json',
  ],
  maxFileSizeBytes: 1024 * 1024, // 1 MiB
  chunkMaxLines: 60,
  guardrails: {
    maxCyclomaticComplexity: 15,
    maxFileLines: 500,
    maxFanOut: 15,
    maxFanIn: 25,
    detectCycles: true,
    detectDeadExports: true,
    detectSecrets: true,
    detectDocsDrift: true,
    entrypoints: ['src/index.ts', 'src/cli.ts', 'index.ts', 'main.py', 'app.py'],
  },
  layers: [],
};

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizePlainObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Configuration must be a JSON object.');
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) {
      throw new Error(`Forbidden configuration key: ${k}`);
    }
    clean[k] = v;
  }
  return clean;
}

function assertStringArray(val: unknown, field: string, maxLen = 200): string[] {
  if (!Array.isArray(val)) {
    throw new Error(`Configuration "${field}" must be an array of strings.`);
  }
  if (val.length > maxLen) {
    throw new Error(`Configuration "${field}" exceeds maximum length of ${maxLen}.`);
  }
  return val.map((item, idx) => {
    if (typeof item !== 'string' || item.length === 0 || item.length > 300) {
      throw new Error(`Configuration "${field}[${idx}]" must be a non-empty string <= 300 chars.`);
    }
    if (!isSafePattern(item)) {
      throw new Error(`Configuration "${field}[${idx}]" contains an unsafe glob pattern.`);
    }
    return item;
  });
}

function assertBoundedInt(val: unknown, field: string, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
    throw new Error(`Configuration "${field}" must be an integer between ${min} and ${max}.`);
  }
  return val;
}

function validateLayers(rawLayers: unknown): LayerRuleConfig[] {
  if (!Array.isArray(rawLayers)) {
    throw new Error('Configuration "layers" must be an array.');
  }
  if (rawLayers.length > 50) {
    throw new Error('Configuration "layers" cannot exceed 50 rules.');
  }
  return rawLayers.map((item, idx) => {
    const obj = sanitizePlainObject(item);
    if (typeof obj.name !== 'string' || !obj.name.trim() || obj.name.length > 64) {
      throw new Error(`Layer rule [${idx}] requires a valid "name".`);
    }
    const patterns = assertStringArray(obj.patterns, `layers[${idx}].patterns`, 50);
    const allowedDependencies = assertStringArray(
      obj.allowedDependencies ?? [],
      `layers[${idx}].allowedDependencies`,
      50,
    );
    return {
      name: obj.name.trim(),
      patterns,
      allowedDependencies,
    };
  });
}

/**
 * Validates and merges a raw configuration object with DEFAULT_CONFIG.
 */
export function validateConfig(raw: unknown): LatticeConfig {
  const obj = sanitizePlainObject(raw);
  const merged: LatticeConfig = {
    dbPath: DEFAULT_CONFIG.dbPath,
    include: [...DEFAULT_CONFIG.include],
    exclude: [...DEFAULT_CONFIG.exclude],
    maxFileSizeBytes: DEFAULT_CONFIG.maxFileSizeBytes,
    chunkMaxLines: DEFAULT_CONFIG.chunkMaxLines,
    guardrails: {
      ...DEFAULT_CONFIG.guardrails,
      entrypoints: [...DEFAULT_CONFIG.guardrails.entrypoints],
    },
    layers: [],
  };

  if (obj.dbPath !== undefined) {
    if (typeof obj.dbPath !== 'string' || !obj.dbPath.trim() || obj.dbPath.length > 260) {
      throw new Error('Configuration "dbPath" must be a non-empty string <= 260 chars.');
    }
    if (path.isAbsolute(obj.dbPath) || obj.dbPath.includes('..') || obj.dbPath.includes('\0')) {
      throw new Error('Configuration "dbPath" must be a relative path inside the repository.');
    }
    merged.dbPath = obj.dbPath.trim();
  }

  if (obj.include !== undefined) {
    merged.include = assertStringArray(obj.include, 'include');
  }
  if (obj.exclude !== undefined) {
    merged.exclude = assertStringArray(obj.exclude, 'exclude');
  }
  if (obj.maxFileSizeBytes !== undefined) {
    merged.maxFileSizeBytes = assertBoundedInt(obj.maxFileSizeBytes, 'maxFileSizeBytes', 1024, 20 * 1024 * 1024);
  }
  if (obj.chunkMaxLines !== undefined) {
    merged.chunkMaxLines = assertBoundedInt(obj.chunkMaxLines, 'chunkMaxLines', 10, 500);
  }

  if (obj.guardrails !== undefined) {
    const g = sanitizePlainObject(obj.guardrails);
    if (g.maxCyclomaticComplexity !== undefined) {
      merged.guardrails.maxCyclomaticComplexity = assertBoundedInt(g.maxCyclomaticComplexity, 'guardrails.maxCyclomaticComplexity', 2, 200);
    }
    if (g.maxFileLines !== undefined) {
      merged.guardrails.maxFileLines = assertBoundedInt(g.maxFileLines, 'guardrails.maxFileLines', 20, 10000);
    }
    if (g.maxFanOut !== undefined) {
      merged.guardrails.maxFanOut = assertBoundedInt(g.maxFanOut, 'guardrails.maxFanOut', 1, 500);
    }
    if (g.maxFanIn !== undefined) {
      merged.guardrails.maxFanIn = assertBoundedInt(g.maxFanIn, 'guardrails.maxFanIn', 1, 500);
    }
    for (const flag of ['detectCycles', 'detectDeadExports', 'detectSecrets', 'detectDocsDrift'] as const) {
      if (g[flag] !== undefined) {
        if (typeof g[flag] !== 'boolean') {
          throw new Error(`Configuration "guardrails.${flag}" must be a boolean.`);
        }
        merged.guardrails[flag] = g[flag] as boolean;
      }
    }
    if (g.entrypoints !== undefined) {
      merged.guardrails.entrypoints = assertStringArray(g.entrypoints, 'guardrails.entrypoints', 100);
    }
  }

  if (obj.layers !== undefined) {
    merged.layers = validateLayers(obj.layers);
  }

  return merged;
}

/**
 * Loads `lattice.config.json` from rootDir if present, otherwise returns defaults.
 */
export function loadConfig(rootDir: string): LatticeConfig {
  const configPath = resolveSafePath(rootDir, 'lattice.config.json', { mustExist: false });
  if (!fs.existsSync(configPath)) {
    return validateConfig({});
  }
  const rawText = fs.readFileSync(configPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid JSON in lattice.config.json: ${(err as Error).message}`);
  }
  return validateConfig(parsed);
}
