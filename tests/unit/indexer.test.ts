import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.js';
import { LatticeDatabase } from '../../src/storage/database.js';
import { LatticeRepository } from '../../src/storage/repository.js';
import { indexRepository } from '../../src/indexer/indexer.js';
import { parseDocument } from '../../src/parsers/registry.js';

describe('Phase 3: Incremental Indexer integration tests', () => {
  let repoDir: string;
  let ldb: LatticeDatabase;
  let repo: LatticeRepository;

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-idx-'));
    fs.cpSync(path.resolve('tests/fixtures/sample-repo'), repoDir, { recursive: true });
    const cfg = loadConfig(repoDir);
    ldb = new LatticeDatabase(path.join(repoDir, cfg.dbPath));
    repo = new LatticeRepository(ldb);
  });

  afterEach(() => {
    ldb.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('indexes fixture repo, skips 100% on unchanged rerun, updates modified and removes deleted', () => {
    const cfg = loadConfig(repoDir);
    const first = indexRepository(repoDir, cfg, repo, { parser: parseDocument });
    expect(first.indexed).toBe(7);
    expect(first.errors).toHaveLength(0);

    // Second run with zero edits -> all skipped
    const second = indexRepository(repoDir, cfg, repo, { parser: parseDocument });
    expect(second.indexed).toBe(0);
    expect(second.skipped).toBe(7);
    expect(second.removed).toBe(0);

    // Modify one file -> only 1 re-indexed
    fs.appendFileSync(path.join(repoDir, 'py/utils.py'), '\ndef clamp_positive(v: float) -> float:\n    return max(0.0, v)\n');
    const third = indexRepository(repoDir, cfg, repo, { parser: parseDocument });
    expect(third.indexed).toBe(1);
    expect(third.skipped).toBe(6);

    // Delete one file -> removed count 1
    fs.unlinkSync(path.join(repoDir, 'py/utils.py'));
    const fourth = indexRepository(repoDir, cfg, repo, { parser: parseDocument });
    expect(fourth.removed).toBe(1);
    expect(repo.getFileByPath('py/utils.py')).toBeNull();
  });
});
