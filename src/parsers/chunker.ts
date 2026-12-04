import crypto from 'node:crypto';
import type { ChunkRecord } from '../core/types.js';
import { estimateTokens } from '../core/tokens.js';

export function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Splits a source file into deterministic, line-bounded chunks (~maxLines) for FTS5 & context bundling.
 */
export function buildLineChunks(
  filePath: string,
  content: string,
  maxLines = 60,
): Array<Omit<ChunkRecord, 'id' | 'fileId'>> {
  const clean = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  if (!clean.trim()) {
    return [];
  }
  const lines = clean.split(/\r?\n/);
  const step = Math.max(10, maxLines);
  const chunks: Array<Omit<ChunkRecord, 'id' | 'fileId'>> = [];

  for (let i = 0; i < lines.length; i += step) {
    const slice = lines.slice(i, i + step);
    const body = slice.join('\n').trimEnd();
    if (!body.trim()) {
      continue;
    }
    const startLine = i + 1;
    const endLine = i + slice.length;
    chunks.push({
      filePath,
      startLine,
      endLine,
      tokenEstimate: estimateTokens(body),
      content: body,
    });
  }

  return chunks;
}
