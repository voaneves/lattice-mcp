import fs from 'node:fs';
import path from 'node:path';
import { matchGlob, resolveSafePath } from '../../core/security.js';
import type { Diagnostic, EdgeRecord, LatticeConfig, SymbolRecord } from '../../core/types.js';

function isExemptFile(filePath: string, config: LatticeConfig, pkgEntrypoints: Set<string>): boolean {
  const lower = filePath.toLowerCase();
  if (
    lower.includes('.test.') ||
    lower.includes('.spec.') ||
    lower.startsWith('tests/') ||
    lower.includes('/tests/') ||
    lower.endsWith('.md') ||
    lower.endsWith('.json') ||
    lower.startsWith('src/web/')
  ) {
    return true;
  }
  if (pkgEntrypoints.has(filePath)) return true;
  return config.guardrails.entrypoints.some((ep) => ep === filePath || matchGlob(ep, filePath));
}

function collectPackageEntrypoints(rootDir: string): Set<string> {
  const eps = new Set<string>();
  const pkgPath = path.join(rootDir, 'package.json');
  if (!fs.existsSync(pkgPath)) return eps;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    const addCandidate = (v: unknown): void => {
      if (typeof v !== 'string') return;
      const clean = v.replace(/^\.\//, '').replace(/^dist\//, 'src/').replace(/\.js$/, '.ts');
      eps.add(clean);
    };
    addCandidate(pkg.main);
    if (typeof pkg.bin === 'string') addCandidate(pkg.bin);
    else if (pkg.bin && typeof pkg.bin === 'object') {
      for (const b of Object.values(pkg.bin as Record<string, unknown>)) addCandidate(b);
    }
  } catch {
    // Ignore malformed package.json
  }
  return eps;
}

export function checkDeadExportsRule(
  rootDir: string,
  symbols: SymbolRecord[],
  edges: EdgeRecord[],
  config: LatticeConfig,
): Diagnostic[] {
  const pkgEntrypoints = collectPackageEntrypoints(rootDir);
  const importedFiles = new Set<string>();
  const referencedNames = new Set<string>();

  for (const e of edges) {
    if ((e.kind === 'imports' || e.kind === 'reexports') && e.targetFile) {
      importedFiles.add(e.targetFile);
    }
    if ((e.kind === 'calls' || e.kind === 'extends' || e.kind === 'implements') && e.targetSymbol) {
      referencedNames.add(e.targetSymbol);
    }
  }

  // Read file text once per unique candidate file to check inline references / lattice-ignore
  const fileTextCache = new Map<string, string>();
  const getText = (relPath: string): string => {
    if (fileTextCache.has(relPath)) return fileTextCache.get(relPath)!;
    try {
      const abs = resolveSafePath(rootDir, relPath, { mustExist: true });
      const txt = fs.readFileSync(abs, 'utf8');
      fileTextCache.set(relPath, txt);
      return txt;
    } catch {
      fileTextCache.set(relPath, '');
      return '';
    }
  };

  // Build global identifier bag across all non-self files for fast accurate export usage checks
  const allFileTexts = new Map<string, string>();
  const uniqueFiles = new Set(symbols.map((s) => s.filePath));
  for (const f of uniqueFiles) {
    allFileTexts.set(f, getText(f));
  }

  const diagnostics: Diagnostic[] = [];
  for (const sym of symbols) {
    if (!sym.exported) continue;
    if (sym.kind === 'interface' || sym.kind === 'type') continue; // Type-only exports are widely used in TS contracts
    if (isExemptFile(sym.filePath, config, pkgEntrypoints)) continue;

    const ownLines = getText(sym.filePath).split(/\r?\n/);
    const prevLine = ownLines[sym.startLine - 2] ?? '';
    const currLine = ownLines[sym.startLine - 1] ?? '';
    if (prevLine.includes('lattice-ignore') || currLine.includes('lattice-ignore')) {
      continue;
    }

    if (referencedNames.has(sym.name)) continue;

    // Check if imported by another file and symbol name appears in another indexed file
    let usedElsewhere = false;
    if (importedFiles.has(sym.filePath)) {
      for (const [otherFile, text] of allFileTexts) {
        if (otherFile === sym.filePath) continue;
        if (text.includes(sym.name)) {
          usedElsewhere = true;
          break;
        }
      }
    }

    if (!usedElsewhere) {
      diagnostics.push({
        ruleId: 'lattice/no-dead-exports',
        category: 'dead-code',
        severity: 'info',
        filePath: sym.filePath,
        line: sym.startLine,
        endLine: sym.endLine,
        message: `Exported ${sym.kind} "${sym.name}" appears unused across indexed modules.`,
        suggestion: 'Remove the `export` keyword if internal-only, or add `// lattice-ignore` if part of a public plugin contract.',
      });
    }
  }

  return diagnostics;
}
