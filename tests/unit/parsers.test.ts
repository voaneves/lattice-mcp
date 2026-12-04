import { describe, it, expect } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/core/config.js';
import { parseDocument } from '../../src/parsers/registry.js';

describe('Phase 3: Multi-language parser unit tests', () => {
  it('parses TypeScript AST symbols, JSDoc, complexity, imports and calls', () => {
    const code = `
import { helper } from './helper.js';
export { helper } from './helper.js';

/** Calculates total. */
export function calc(a: number, b: number): number {
  if (a > 0 && b > 0) {
    return helper(a + b);
  }
  return 0;
}

export class Engine extends BaseEngine {
  run() {
    return calc(1, 2);
  }
}
`;
    const parsed = parseDocument('src/main.ts', code, DEFAULT_CONFIG);
    expect(parsed).not.toBeNull();
    expect(parsed!.language).toBe('typescript');

    const calcSym = parsed!.symbols.find((s) => s.name === 'calc');
    expect(calcSym).toBeDefined();
    expect(calcSym!.exported).toBe(true);
    expect(calcSym!.doc).toContain('Calculates total');
    expect(calcSym!.complexity).toBe(3); // base 1 + if + &&

    const methodSym = parsed!.symbols.find((s) => s.qualifiedName === 'Engine.run');
    expect(methodSym).toBeDefined();
    expect(methodSym!.kind).toBe('method');

    expect(parsed!.edges.some((e) => e.kind === 'imports' && e.targetRaw === './helper.js')).toBe(true);
    expect(parsed!.edges.some((e) => e.kind === 'reexports' && e.targetRaw === './helper.js')).toBe(true);
    expect(parsed!.edges.some((e) => e.kind === 'extends' && e.targetRaw === 'BaseEngine')).toBe(true);
    expect(parsed!.edges.some((e) => e.kind === 'calls' && e.targetSymbol === 'helper')).toBe(true);
  });

  it('parses Python classes, methods, async defs, relative imports and complexity', () => {
    const py = `from .utils import clean

class Analyzer(Base):
    """Main analyzer."""

    def score(self, x: int) -> int:
        if x > 0 and x < 10:
            return clean(x)
        return 0

async def run_job():
    return True
`;
    const parsed = parseDocument('pkg/analyzer.py', py, DEFAULT_CONFIG);
    expect(parsed).not.toBeNull();
    expect(parsed!.language).toBe('python');
    expect(parsed!.symbols.map((s) => s.qualifiedName)).toEqual([
      'Analyzer',
      'Analyzer.score',
      'run_job',
    ]);
    const scoreSym = parsed!.symbols.find((s) => s.qualifiedName === 'Analyzer.score')!;
    expect(scoreSym.complexity).toBe(3); // base 1 + if + and
    expect(parsed!.edges.some((e) => e.kind === 'imports' && e.targetRaw === '.utils')).toBe(true);
    expect(parsed!.edges.some((e) => e.kind === 'extends' && e.targetRaw === 'Base')).toBe(true);
  });

  it('parses Markdown sections, relative links and symbol mentions', () => {
    const md = `# Title\n\nSee [code](../src/main.ts) and [ext](https://example.com) using \`computeRiskWeight\`.\n\n## Sub\nText.\n`;
    const parsed = parseDocument('docs/guide.md', md, DEFAULT_CONFIG);
    expect(parsed).not.toBeNull();
    expect(parsed!.symbols).toHaveLength(2);
    expect(parsed!.symbols[1]!.qualifiedName).toBe('Title > Sub');
    const docLinks = parsed!.edges.filter((e) => e.kind === 'doc_link');
    expect(docLinks).toHaveLength(1);
    expect(docLinks[0]!.targetRaw).toBe('../src/main.ts');
    expect(parsed!.edges.some((e) => e.kind === 'mentions' && e.targetSymbol === 'computeRiskWeight')).toBe(true);
  });

  it('parses package.json scripts and generic JSON manifests', () => {
    const pkg = JSON.stringify({ name: 'demo', description: 'Demo pkg', scripts: { build: 'tsc' } }, null, 2);
    const parsed = parseDocument('package.json', pkg, DEFAULT_CONFIG);
    expect(parsed!.symbols.some((s) => s.name === 'demo')).toBe(true);
    expect(parsed!.symbols.some((s) => s.name === 'script:build')).toBe(true);
  });
});
