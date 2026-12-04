import type { EdgeRecord, SymbolRecord } from '../core/types.js';
import { sha256Text } from './chunker.js';

export interface PythonParseResult {
  symbols: Array<Omit<SymbolRecord, 'id' | 'fileId'>>;
  edges: Array<Omit<EdgeRecord, 'id'>>;
}

interface PyBlock {
  indent: number;
  kind: 'class' | 'function' | 'method';
  name: string;
  qualifiedName: string;
  startLine: number;
  signature: string;
  doc: string;
  complexity: number;
  exported: boolean;
}

const PY_CALL_SKIP = new Set([
  'if',
  'elif',
  'while',
  'for',
  'return',
  'print',
  'len',
  'str',
  'int',
  'float',
  'bool',
  'list',
  'dict',
  'set',
  'tuple',
  'range',
  'enumerate',
  'isinstance',
  'super',
]);

function countIndent(line: string): number {
  let spaces = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === ' ') spaces++;
    else if (ch === '\t') spaces += 4;
    else break;
  }
  return spaces;
}

function extractTripleDocstring(lines: string[], bodyStartIdx: number): string {
  for (let i = bodyStartIdx; i < Math.min(lines.length, bodyStartIdx + 4); i++) {
    const t = lines[i]!.trim();
    if (!t || t.startsWith('#')) continue;
    const quote = t.startsWith('"""') ? '"""' : t.startsWith("'''") ? "'''" : null;
    if (!quote) return '';
    const afterOpen = t.slice(3);
    const closeIdx = afterOpen.indexOf(quote);
    if (closeIdx !== -1) {
      return afterOpen.slice(0, closeIdx).trim().slice(0, 500);
    }
    const collected = [afterOpen];
    for (let j = i + 1; j < Math.min(lines.length, i + 25); j++) {
      const part = lines[j]!;
      const endIdx = part.indexOf(quote);
      if (endIdx !== -1) {
        collected.push(part.slice(0, endIdx));
        return collected.join(' ').replace(/\s+/g, ' ').trim().slice(0, 500);
      }
      collected.push(part.trim());
    }
    // Unclosed triple quote handled safely without hanging
    return collected.join(' ').replace(/\s+/g, ' ').trim().slice(0, 500);
  }
  return '';
}

function recordPythonLineActivity(
  filePath: string,
  trimmed: string,
  lineNo: number,
  active: PyBlock | undefined,
  edges: Array<Omit<EdgeRecord, 'id'>>,
): void {
  const fromImportMatch = /^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$/.exec(trimmed);
  if (fromImportMatch) {
    edges.push({
      sourceFile: filePath,
      sourceSymbol: active?.qualifiedName ?? null,
      targetRaw: fromImportMatch[1]!,
      targetFile: null,
      targetSymbol: null,
      kind: 'imports',
      line: lineNo,
    });
    return;
  }

  const importMatch = /^import\s+([A-Za-z_][A-Za-z0-9_.,\s]*)$/.exec(trimmed);
  if (importMatch) {
    const mods = importMatch[1]!
      .split(',')
      .map((m) => m.trim().split(/\s+as\s+/)[0]!.trim())
      .filter(Boolean);
    for (const mod of mods) {
      edges.push({
        sourceFile: filePath,
        sourceSymbol: active?.qualifiedName ?? null,
        targetRaw: mod,
        targetFile: null,
        targetSymbol: null,
        kind: 'imports',
        line: lineNo,
      });
    }
    return;
  }

  if (active && (active.kind === 'function' || active.kind === 'method')) {
    if (/^(if|elif|for|while|except)\b/.test(trimmed)) active.complexity++;
    const boolOps = trimmed.match(/\b(and|or)\b/g);
    if (boolOps) active.complexity += boolOps.length;
  }

  const callRegex = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let callMatch: RegExpExecArray | null;
  while ((callMatch = callRegex.exec(trimmed)) !== null) {
    const callee = callMatch[1]!;
    if (!PY_CALL_SKIP.has(callee)) {
      edges.push({
        sourceFile: filePath,
        sourceSymbol: active?.qualifiedName ?? null,
        targetRaw: callee,
        targetFile: null,
        targetSymbol: callee,
        kind: 'calls',
        line: lineNo,
      });
    }
  }
}

export function parsePythonFile(filePath: string, content: string): PythonParseResult {
  const clean = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines = clean.split(/\r?\n/);

  const symbols: Array<Omit<SymbolRecord, 'id' | 'fileId'>> = [];
  const edges: Array<Omit<EdgeRecord, 'id'>> = [];
  const blockStack: PyBlock[] = [];
  let inTripleQuote: '"""' | "'''" | null = null;

  const finalizeBlocksAboveOrEqual = (indent: number, endLine: number): void => {
    while (blockStack.length > 0 && blockStack[blockStack.length - 1]!.indent >= indent) {
      const blk = blockStack.pop()!;
      const bodyText = lines.slice(blk.startLine - 1, Math.max(blk.startLine, endLine)).join('\n');
      symbols.push({
        filePath,
        name: blk.name,
        qualifiedName: blk.qualifiedName,
        kind: blk.kind,
        exported: blk.exported,
        startLine: blk.startLine,
        endLine: Math.max(blk.startLine, endLine),
        signature: blk.signature,
        doc: blk.doc,
        complexity: blk.complexity,
        bodyHash: sha256Text(bodyText),
      });
    }
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const rawLine = lines[idx]!;
    const trimmed = rawLine.trim();

    if (inTripleQuote) {
      if (trimmed.includes(inTripleQuote)) inTripleQuote = null;
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = countIndent(rawLine);
    finalizeBlocksAboveOrEqual(indent, lineNo - 1);

    if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
      const q = trimmed.startsWith('"""') ? '"""' : "'''";
      if (!trimmed.slice(3).includes(q)) inTripleQuote = q;
      continue;
    }

    const classMatch = /^class\s+([\p{L}_][\p{L}\p{N}_]*)(?:\(([^)]*)\))?\s*:/u.exec(trimmed);
    if (classMatch) {
      const clsName = classMatch[1]!;
      for (const base of (classMatch[2] ?? '').split(',').map((b) => b.trim()).filter(Boolean)) {
        edges.push({
          sourceFile: filePath,
          sourceSymbol: clsName,
          targetRaw: base,
          targetFile: null,
          targetSymbol: base,
          kind: 'extends',
          line: lineNo,
        });
      }
      blockStack.push({
        indent,
        kind: 'class',
        name: clsName,
        qualifiedName: clsName,
        startLine: lineNo,
        signature: trimmed.slice(0, 220),
        doc: extractTripleDocstring(lines, idx + 1),
        complexity: 1,
        exported: !clsName.startsWith('_'),
      });
      continue;
    }

    const defMatch = /^(?:async\s+)?def\s+([\p{L}_][\p{L}\p{N}_]*)\s*\(([^)]*)\)/u.exec(trimmed);
    if (defMatch) {
      const fnName = defMatch[1]!;
      const parentClass = [...blockStack].reverse().find((b) => b.kind === 'class');
      const isMethod = Boolean(parentClass && indent > parentClass.indent);
      blockStack.push({
        indent,
        kind: isMethod ? 'method' : 'function',
        name: fnName,
        qualifiedName: isMethod && parentClass ? `${parentClass.name}.${fnName}` : fnName,
        startLine: lineNo,
        signature: trimmed.slice(0, 220),
        doc: extractTripleDocstring(lines, idx + 1),
        complexity: 1,
        exported: !isMethod && !fnName.startsWith('_'),
      });
      continue;
    }

    recordPythonLineActivity(filePath, trimmed, lineNo, blockStack[blockStack.length - 1], edges);
  }

  finalizeBlocksAboveOrEqual(-1, lines.length);
  symbols.sort((a, b) => a.startLine - b.startLine);
  return { symbols, edges };
}
