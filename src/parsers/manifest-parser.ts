import path from 'node:path';
import type { EdgeRecord, SymbolRecord } from '../core/types.js';
import { sha256Text } from './chunker.js';

export interface ManifestParseResult {
  symbols: Array<Omit<SymbolRecord, 'id' | 'fileId'>>;
  edges: Array<Omit<EdgeRecord, 'id'>>;
}

export function parseManifestFile(filePath: string, content: string): ManifestParseResult {
  const clean = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines = clean.split(/\r?\n/);
  const lineCount = Math.max(1, lines.length);

  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    // Tolerate invalid JSON or JSONC without throwing
    return {
      symbols: [
        {
          filePath,
          name: path.basename(filePath),
          qualifiedName: filePath,
          kind: 'module',
          exported: false,
          startLine: 1,
          endLine: lineCount,
          signature: `${path.basename(filePath)} (unparsed JSON)`,
          doc: '',
          complexity: 1,
          bodyHash: sha256Text(clean),
        },
      ],
      edges: [],
    };
  }

  const symbols: Array<Omit<SymbolRecord, 'id' | 'fileId'>> = [];
  const edges: Array<Omit<EdgeRecord, 'id'>> = [];

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    const baseName = path.basename(filePath).toLowerCase();

    if (baseName === 'package.json') {
      const pkgName = typeof obj.name === 'string' ? obj.name : 'package.json';
      symbols.push({
        filePath,
        name: pkgName,
        qualifiedName: `package:${pkgName}`,
        kind: 'module',
        exported: true,
        startLine: 1,
        endLine: lineCount,
        signature: `package.json (${pkgName})`,
        doc: typeof obj.description === 'string' ? obj.description.slice(0, 300) : '',
        complexity: 1,
        bodyHash: sha256Text(clean),
      });

      if (obj.scripts && typeof obj.scripts === 'object') {
        for (const [scriptName, cmd] of Object.entries(obj.scripts as Record<string, unknown>)) {
          symbols.push({
            filePath,
            name: `script:${scriptName}`,
            qualifiedName: `scripts.${scriptName}`,
            kind: 'property',
            exported: false,
            startLine: 1,
            endLine: lineCount,
            signature: `${scriptName}: ${String(cmd).slice(0, 140)}`,
            doc: '',
            complexity: 1,
            bodyHash: sha256Text(`${scriptName}:${String(cmd)}`),
          });
        }
      }
    } else {
      for (const key of Object.keys(obj).slice(0, 40)) {
        symbols.push({
          filePath,
          name: key,
          qualifiedName: `${path.basename(filePath)}.${key}`,
          kind: 'property',
          exported: false,
          startLine: 1,
          endLine: lineCount,
          signature: `json key "${key}"`,
          doc: '',
          complexity: 1,
          bodyHash: sha256Text(key),
        });
      }
    }
  }

  return { symbols, edges };
}
