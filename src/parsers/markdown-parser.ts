import type { EdgeRecord, SymbolRecord } from '../core/types.js';
import { sha256Text } from './chunker.js';

export interface MarkdownParseResult {
  symbols: Array<Omit<SymbolRecord, 'id' | 'fileId'>>;
  edges: Array<Omit<EdgeRecord, 'id'>>;
}

export function parseMarkdownFile(filePath: string, content: string): MarkdownParseResult {
  const clean = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines = clean.split(/\r?\n/);

  const symbols: Array<Omit<SymbolRecord, 'id' | 'fileId'>> = [];
  const edges: Array<Omit<EdgeRecord, 'id'>> = [];

  const headingStack: Array<{ level: number; text: string }> = [];
  const pendingHeadings: Array<{
    name: string;
    qualifiedName: string;
    startLine: number;
    signature: string;
    level: number;
  }> = [];

  let inFence = false;
  let currentSectionName: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i]!;
    const trimmed = raw.trim();

    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const hMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1]!.length;
      const title = hMatch[2]!.trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text: title });
      const qualified = headingStack.map((h) => h.text).join(' > ');
      currentSectionName = qualified;
      pendingHeadings.push({
        name: title,
        qualifiedName: qualified,
        startLine: lineNo,
        signature: trimmed.slice(0, 220),
        level,
      });
      continue;
    }

    // Relative Markdown links [label](target)
    const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(raw)) !== null) {
      const target = m[1]!.trim();
      if (!target || target.startsWith('#') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
        continue;
      }
      edges.push({
        sourceFile: filePath,
        sourceSymbol: currentSectionName,
        targetRaw: target,
        targetFile: null,
        targetSymbol: null,
        kind: 'doc_link',
        line: lineNo,
      });
    }

    // Backtick code mentions `symbolName`
    const codeRe = /`([A-Za-z_][A-Za-z0-9_.]{2,64})`/g;
    let cm: RegExpExecArray | null;
    while ((cm = codeRe.exec(raw)) !== null) {
      const ident = cm[1]!;
      edges.push({
        sourceFile: filePath,
        sourceSymbol: currentSectionName,
        targetRaw: ident,
        targetFile: null,
        targetSymbol: ident,
        kind: 'mentions',
        line: lineNo,
      });
    }
  }

  for (let i = 0; i < pendingHeadings.length; i++) {
    const curr = pendingHeadings[i]!;
    const next = pendingHeadings[i + 1];
    const endLine = next ? next.startLine - 1 : lines.length;
    const body = lines.slice(curr.startLine - 1, Math.max(curr.startLine, endLine)).join('\n');
    symbols.push({
      filePath,
      name: curr.name,
      qualifiedName: curr.qualifiedName,
      kind: 'section',
      exported: curr.level <= 2,
      startLine: curr.startLine,
      endLine: Math.max(curr.startLine, endLine),
      signature: curr.signature,
      doc: '',
      complexity: 1,
      bodyHash: sha256Text(body),
    });
  }

  return { symbols, edges };
}
