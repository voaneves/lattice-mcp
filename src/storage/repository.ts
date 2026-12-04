import type {
  AuditReport,
  ChunkRecord,
  EdgeKind,
  EdgeRecord,
  FileRecord,
  Language,
  SymbolKind,
  SymbolRecord,
} from '../core/types.js';
import type { LatticeDatabase } from './database.js';
import { buildSafeFtsQuery, expandIdentifierTokens } from './fts.js';

export interface SymbolFtsRow {
  symbol: SymbolRecord;
  bm25Rank: number;
}

export interface ChunkFtsRow {
  chunk: ChunkRecord;
  bm25Rank: number;
}

export interface DatabaseStats {
  totalFiles: number;
  totalSymbols: number;
  totalEdges: number;
  totalChunks: number;
  languages: Record<string, number>;
}

export class LatticeRepository {
  private readonly ldb: LatticeDatabase;

  constructor(ldb: LatticeDatabase) {
    this.ldb = ldb;
  }

  private runInTransaction<T>(fn: () => T): T {
    this.ldb.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.ldb.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.ldb.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure if connection already closed
      }
      throw err;
    }
  }

  upsertFileBundle(
    file: Omit<FileRecord, 'id'>,
    symbols: Array<Omit<SymbolRecord, 'id' | 'fileId'>>,
    edges: Array<Omit<EdgeRecord, 'id'>>,
    chunks: Array<Omit<ChunkRecord, 'id' | 'fileId'>>,
  ): number {
    return this.runInTransaction(() => {
      const existing = this.ldb.db
        .prepare('SELECT id FROM files WHERE path = ?')
        .get(file.path) as { id: number } | undefined;

      let fileId: number;
      if (existing) {
        fileId = existing.id;
        // Clean old FTS rows before cascading/deleting relational rows
        this.ldb.db
          .prepare('DELETE FROM fts_symbols WHERE symbol_id IN (SELECT id FROM symbols WHERE file_id = ?)')
          .run(fileId);
        this.ldb.db
          .prepare('DELETE FROM fts_chunks WHERE chunk_id IN (SELECT id FROM chunks WHERE file_id = ?)')
          .run(fileId);
        this.ldb.db.prepare('DELETE FROM symbols WHERE file_id = ?').run(fileId);
        this.ldb.db.prepare('DELETE FROM chunks WHERE file_id = ?').run(fileId);
        this.ldb.db.prepare('DELETE FROM edges WHERE source_file = ?').run(file.path);

        this.ldb.db
          .prepare(
            `UPDATE files SET language = ?, sha256 = ?, size_bytes = ?, line_count = ?, mtime_ms = ?, indexed_at = ?
             WHERE id = ?`,
          )
          .run(
            file.language,
            file.sha256,
            file.sizeBytes,
            file.lineCount,
            file.mtimeMs,
            file.indexedAt,
            fileId,
          );
      } else {
        const res = this.ldb.db
          .prepare(
            `INSERT INTO files (path, language, sha256, size_bytes, line_count, mtime_ms, indexed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            file.path,
            file.language,
            file.sha256,
            file.sizeBytes,
            file.lineCount,
            file.mtimeMs,
            file.indexedAt,
          );
        fileId = Number(res.lastInsertRowid);
      }

      const insertSym = this.ldb.db.prepare(
        `INSERT INTO symbols (file_id, file_path, name, qualified_name, kind, exported, start_line, end_line, signature, doc, complexity, body_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFtsSym = this.ldb.db.prepare(
        `INSERT INTO fts_symbols (symbol_id, name, qualified_name, signature, doc, file_path, search_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const s of symbols) {
        const symRes = insertSym.run(
          fileId,
          s.filePath,
          s.name,
          s.qualifiedName,
          s.kind,
          s.exported ? 1 : 0,
          s.startLine,
          s.endLine,
          s.signature,
          s.doc,
          s.complexity,
          s.bodyHash,
        );
        const symId = Number(symRes.lastInsertRowid);
        const searchTokens = expandIdentifierTokens(`${s.name} ${s.qualifiedName} ${s.filePath}`);
        insertFtsSym.run(symId, s.name, s.qualifiedName, s.signature, s.doc, s.filePath, searchTokens);
      }

      const insertEdge = this.ldb.db.prepare(
        `INSERT INTO edges (source_file, source_symbol, target_raw, target_file, target_symbol, kind, line)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const e of edges) {
        insertEdge.run(
          e.sourceFile,
          e.sourceSymbol,
          e.targetRaw,
          e.targetFile,
          e.targetSymbol,
          e.kind,
          e.line,
        );
      }

      const insertChunk = this.ldb.db.prepare(
        `INSERT INTO chunks (file_id, file_path, start_line, end_line, token_estimate, content)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertFtsChunk = this.ldb.db.prepare(
        `INSERT INTO fts_chunks (chunk_id, file_path, content, search_tokens)
         VALUES (?, ?, ?, ?)`,
      );
      for (const c of chunks) {
        const chRes = insertChunk.run(
          fileId,
          c.filePath,
          c.startLine,
          c.endLine,
          c.tokenEstimate,
          c.content,
        );
        const chId = Number(chRes.lastInsertRowid);
        const searchTokens = expandIdentifierTokens(`${c.filePath} ${c.content}`);
        insertFtsChunk.run(chId, c.filePath, c.content, searchTokens);
      }

      return fileId;
    });
  }

  deleteFileByPath(relPath: string): boolean {
    return this.runInTransaction(() => {
      const existing = this.ldb.db
        .prepare('SELECT id FROM files WHERE path = ?')
        .get(relPath) as { id: number } | undefined;
      if (!existing) {
        return false;
      }
      this.ldb.db
        .prepare('DELETE FROM fts_symbols WHERE symbol_id IN (SELECT id FROM symbols WHERE file_id = ?)')
        .run(existing.id);
      this.ldb.db
        .prepare('DELETE FROM fts_chunks WHERE chunk_id IN (SELECT id FROM chunks WHERE file_id = ?)')
        .run(existing.id);
      this.ldb.db.prepare('DELETE FROM edges WHERE source_file = ?').run(relPath);
      this.ldb.db.prepare('UPDATE edges SET target_file = NULL WHERE target_file = ?').run(relPath);
      this.ldb.db.prepare('DELETE FROM files WHERE id = ?').run(existing.id);
      return true;
    });
  }

  updateEdgeTargets(updates: Array<{ id: number; targetFile: string | null }>): void {
    if (updates.length === 0) return;
    this.runInTransaction(() => {
      const stmt = this.ldb.db.prepare('UPDATE edges SET target_file = ? WHERE id = ?');
      for (const u of updates) {
        stmt.run(u.targetFile, u.id);
      }
    });
  }

  getAllFiles(): FileRecord[] {
    const rows = this.ldb.db
      .prepare('SELECT id, path, language, sha256, size_bytes, line_count, mtime_ms, indexed_at FROM files ORDER BY path')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapFileRow);
  }

  getFileByPath(relPath: string): FileRecord | null {
    const row = this.ldb.db
      .prepare('SELECT id, path, language, sha256, size_bytes, line_count, mtime_ms, indexed_at FROM files WHERE path = ?')
      .get(relPath) as Record<string, unknown> | undefined;
    return row ? mapFileRow(row) : null;
  }

  getSymbolsByFile(relPath: string): SymbolRecord[] {
    const rows = this.ldb.db
      .prepare('SELECT * FROM symbols WHERE file_path = ? ORDER BY start_line, id')
      .all(relPath) as Array<Record<string, unknown>>;
    return rows.map(mapSymbolRow);
  }

  getAllSymbols(): SymbolRecord[] {
    const rows = this.ldb.db
      .prepare('SELECT * FROM symbols ORDER BY file_path, start_line')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapSymbolRow);
  }

  getSymbolById(id: number): SymbolRecord | null {
    const row = this.ldb.db
      .prepare('SELECT * FROM symbols WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapSymbolRow(row) : null;
  }

  findSymbolsByName(nameOrQualified: string): SymbolRecord[] {
    const rows = this.ldb.db
      .prepare('SELECT * FROM symbols WHERE name = ? OR qualified_name = ? ORDER BY exported DESC, file_path, start_line')
      .all(nameOrQualified, nameOrQualified) as Array<Record<string, unknown>>;
    return rows.map(mapSymbolRow);
  }

  getAllEdges(): EdgeRecord[] {
    const rows = this.ldb.db
      .prepare('SELECT * FROM edges ORDER BY source_file, line, id')
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapEdgeRow);
  }

  getEdgesFromFile(relPath: string): EdgeRecord[] {
    const rows = this.ldb.db
      .prepare('SELECT * FROM edges WHERE source_file = ? ORDER BY line, id')
      .all(relPath) as Array<Record<string, unknown>>;
    return rows.map(mapEdgeRow);
  }

  getEdgesToFile(relPath: string): EdgeRecord[] {
    const rows = this.ldb.db
      .prepare('SELECT * FROM edges WHERE target_file = ? ORDER BY source_file, line')
      .all(relPath) as Array<Record<string, unknown>>;
    return rows.map(mapEdgeRow);
  }

  getChunksByFile(relPath: string): ChunkRecord[] {
    const rows = this.ldb.db
      .prepare('SELECT * FROM chunks WHERE file_path = ? ORDER BY start_line')
      .all(relPath) as Array<Record<string, unknown>>;
    return rows.map(mapChunkRow);
  }

  searchFtsSymbols(rawQuery: string, limit = 30): SymbolFtsRow[] {
    const safeQuery = buildSafeFtsQuery(rawQuery);
    if (!safeQuery) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.ldb.db
      .prepare(
        `SELECT s.*, bm25(fts_symbols, 5.0, 4.0, 2.0, 1.0, 0.5, 2.5) AS bm25_rank
         FROM fts_symbols
         JOIN symbols s ON s.id = CAST(fts_symbols.symbol_id AS INTEGER)
         WHERE fts_symbols MATCH ?
         ORDER BY bm25_rank ASC
         LIMIT ?`,
      )
      .all(safeQuery, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      symbol: mapSymbolRow(r),
      bm25Rank: Number(r.bm25_rank ?? 0),
    }));
  }

  searchFtsChunks(rawQuery: string, limit = 20): ChunkFtsRow[] {
    const safeQuery = buildSafeFtsQuery(rawQuery);
    if (!safeQuery) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.ldb.db
      .prepare(
        `SELECT c.*, bm25(fts_chunks, 0.5, 2.0, 1.5) AS bm25_rank
         FROM fts_chunks
         JOIN chunks c ON c.id = CAST(fts_chunks.chunk_id AS INTEGER)
         WHERE fts_chunks MATCH ?
         ORDER BY bm25_rank ASC
         LIMIT ?`,
      )
      .all(safeQuery, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      chunk: mapChunkRow(r),
      bm25Rank: Number(r.bm25_rank ?? 0),
    }));
  }

  saveAuditSnapshot(report: AuditReport): void {
    this.ldb.db
      .prepare('INSERT INTO audits (generated_at, health_score, grade, report_json) VALUES (?, ?, ?, ?)')
      .run(report.generatedAt, report.healthScore, report.grade, JSON.stringify(report));
  }

  getLatestAuditSnapshot(): AuditReport | null {
    const row = this.ldb.db
      .prepare('SELECT report_json FROM audits ORDER BY id DESC LIMIT 1')
      .get() as { report_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.report_json) as AuditReport;
    } catch {
      return null;
    }
  }

  getStats(): DatabaseStats {
    const totalFiles = Number(
      (this.ldb.db.prepare('SELECT COUNT(*) AS c FROM files').get() as { c: number }).c,
    );
    const totalSymbols = Number(
      (this.ldb.db.prepare('SELECT COUNT(*) AS c FROM symbols').get() as { c: number }).c,
    );
    const totalEdges = Number(
      (this.ldb.db.prepare('SELECT COUNT(*) AS c FROM edges').get() as { c: number }).c,
    );
    const totalChunks = Number(
      (this.ldb.db.prepare('SELECT COUNT(*) AS c FROM chunks').get() as { c: number }).c,
    );
    const langRows = this.ldb.db
      .prepare('SELECT language, COUNT(*) AS c FROM files GROUP BY language')
      .all() as Array<{ language: string; c: number }>;
    const languages: Record<string, number> = {};
    for (const lr of langRows) {
      languages[lr.language] = Number(lr.c);
    }
    return { totalFiles, totalSymbols, totalEdges, totalChunks, languages };
  }
}

function mapFileRow(r: Record<string, unknown>): FileRecord {
  return {
    id: Number(r.id),
    path: String(r.path),
    language: String(r.language) as Language,
    sha256: String(r.sha256),
    sizeBytes: Number(r.size_bytes),
    lineCount: Number(r.line_count),
    mtimeMs: Number(r.mtime_ms),
    indexedAt: String(r.indexed_at),
  };
}

function mapSymbolRow(r: Record<string, unknown>): SymbolRecord {
  return {
    id: Number(r.id),
    fileId: Number(r.file_id),
    filePath: String(r.file_path),
    name: String(r.name),
    qualifiedName: String(r.qualified_name),
    kind: String(r.kind) as SymbolKind,
    exported: Boolean(r.exported),
    startLine: Number(r.start_line),
    endLine: Number(r.end_line),
    signature: String(r.signature),
    doc: String(r.doc),
    complexity: Number(r.complexity),
    bodyHash: String(r.body_hash),
  };
}

function mapEdgeRow(r: Record<string, unknown>): EdgeRecord {
  return {
    id: Number(r.id),
    sourceFile: String(r.source_file),
    sourceSymbol: r.source_symbol != null ? String(r.source_symbol) : null,
    targetRaw: String(r.target_raw),
    targetFile: r.target_file != null ? String(r.target_file) : null,
    targetSymbol: r.target_symbol != null ? String(r.target_symbol) : null,
    kind: String(r.kind) as EdgeKind,
    line: Number(r.line),
  };
}

function mapChunkRow(r: Record<string, unknown>): ChunkRecord {
  return {
    id: Number(r.id),
    fileId: Number(r.file_id),
    filePath: String(r.file_path),
    startLine: Number(r.start_line),
    endLine: Number(r.end_line),
    tokenEstimate: Number(r.token_estimate),
    content: String(r.content),
  };
}
