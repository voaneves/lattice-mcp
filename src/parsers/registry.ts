import path from 'node:path';
import type { Language, LatticeConfig, ParsedDocument } from '../core/types.js';
import { buildLineChunks } from './chunker.js';
import { parseTypeScriptFile } from './typescript-parser.js';
import { parsePythonFile } from './python-parser.js';
import { parseMarkdownFile } from './markdown-parser.js';
import { parseManifestFile } from './manifest-parser.js';

const EXTENSION_LANGUAGE: Record<string, Language> = {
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

export function detectLanguage(filePath: string): Language | null {
  const ext = path.extname(filePath).toLowerCase();
  return EXTENSION_LANGUAGE[ext] ?? null;
}

export function parseDocument(
  relPath: string,
  content: string,
  config: LatticeConfig,
): ParsedDocument | null {
  const language = detectLanguage(relPath);
  if (!language) {
    return null;
  }

  const clean = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lineCount = clean === '' ? 0 : clean.split(/\r?\n/).length;
  const chunks = buildLineChunks(relPath, clean, config.chunkMaxLines);

  if (language === 'typescript' || language === 'javascript') {
    const res = parseTypeScriptFile(relPath, clean, language);
    return { language, lineCount, symbols: res.symbols, edges: res.edges, chunks };
  }

  if (language === 'python') {
    const res = parsePythonFile(relPath, clean);
    return { language, lineCount, symbols: res.symbols, edges: res.edges, chunks };
  }

  if (language === 'markdown') {
    const res = parseMarkdownFile(relPath, clean);
    return { language, lineCount, symbols: res.symbols, edges: res.edges, chunks };
  }

  const res = parseManifestFile(relPath, clean);
  return { language, lineCount, symbols: res.symbols, edges: res.edges, chunks };
}
