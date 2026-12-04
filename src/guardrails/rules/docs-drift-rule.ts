import fs from 'node:fs';
import path from 'node:path';
import { resolveSafePath } from '../../core/security.js';
import type { Diagnostic, EdgeRecord } from '../../core/types.js';

export function checkDocsDriftRule(
  rootDir: string,
  edges: EdgeRecord[],
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const edge of edges) {
    if (edge.kind !== 'doc_link') continue;
    const rawTarget = edge.targetRaw.split('#')[0]!.split('?')[0]!;
    if (!rawTarget) continue;

    // Try relative to markdown file dir first, then repo root
    const relFromDoc = path.posix.join(path.posix.dirname(edge.sourceFile), rawTarget);
    let exists = false;
    let escaped = false;

    for (const candidate of [relFromDoc, rawTarget]) {
      try {
        const resolved = resolveSafePath(rootDir, candidate, { mustExist: true });
        if (fs.existsSync(resolved)) {
          exists = true;
          break;
        }
      } catch (err) {
        if ((err as Error).message.includes('escapes repository root')) {
          escaped = true;
        }
      }
    }

    if (!exists) {
      diagnostics.push({
        ruleId: 'lattice/docs-broken-link',
        category: 'docs',
        severity: escaped ? 'error' : 'warning',
        filePath: edge.sourceFile,
        line: edge.line,
        message: escaped
          ? `Documentation link "${edge.targetRaw}" points outside repository root.`
          : `Broken documentation link "${edge.targetRaw}" does not resolve to an existing file.`,
        suggestion: 'Update or remove the broken relative Markdown link.',
      });
    }
  }

  return diagnostics;
}
