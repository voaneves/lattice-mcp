import ts from 'typescript';
import type { EdgeRecord, Language, SymbolKind, SymbolRecord } from '../core/types.js';
import { sha256Text } from './chunker.js';

export interface TypeScriptParseResult {
  symbols: Array<Omit<SymbolRecord, 'id' | 'fileId'>>;
  edges: Array<Omit<EdgeRecord, 'id'>>;
}

interface AstFrame {
  node: ts.Node;
  scopeName: string | null;
  className: string | null;
}

interface ParseContext {
  sf: ts.SourceFile;
  filePath: string;
  symbols: Array<Omit<SymbolRecord, 'id' | 'fileId'>>;
  edges: Array<Omit<EdgeRecord, 'id'>>;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function getLineSpan(sf: ts.SourceFile, node: ts.Node): { startLine: number; endLine: number } {
  const start = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const end = sf.getLineAndCharacterOfPosition(node.getEnd());
  return {
    startLine: start.line + 1,
    endLine: Math.max(start.line + 1, end.line + 1),
  };
}

function getFirstLineSignature(sf: ts.SourceFile, node: ts.Node): string {
  const full = node.getText(sf);
  const braceIdx = full.indexOf('{');
  const head = braceIdx > 0 ? full.slice(0, braceIdx) : full.split(/\r?\n/)[0] ?? '';
  return head.replace(/\s+/g, ' ').trim().slice(0, 220);
}

function cleanDocComment(raw: string): string {
  return raw
    .replace(/^\/\*\*/, '')
    .replace(/\*\/$/, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\*\s?/, '').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 500);
}

function extractLeadingJsDoc(sf: ts.SourceFile, node: ts.Node): string {
  const docs = ts.getJSDocCommentsAndTags(node);
  if (!docs || docs.length === 0) {
    const fullText = sf.getFullText();
    const ranges = ts.getLeadingCommentRanges(fullText, node.pos) ?? [];
    for (let i = ranges.length - 1; i >= 0; i--) {
      const r = ranges[i]!;
      const txt = fullText.slice(r.pos, r.end);
      if (txt.startsWith('/**')) return cleanDocComment(txt);
    }
    return '';
  }
  const parts: string[] = [];
  for (const d of docs) {
    if (ts.isJSDoc(d) && typeof d.comment === 'string') {
      parts.push(d.comment.trim());
    } else if (ts.isJSDoc(d) && Array.isArray(d.comment)) {
      parts.push(d.comment.map((c) => c.text).join('').trim());
    }
  }
  return parts.join(' ').trim().slice(0, 500);
}

/**
 * Iterative cyclomatic complexity counter (immune to deeply nested AST stack overflow).
 */
function computeComplexity(root: ts.Node): number {
  let complexity = 1;
  const stack: ts.Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    switch (node.kind) {
      case ts.SyntaxKind.IfStatement:
      case ts.SyntaxKind.ForStatement:
      case ts.SyntaxKind.ForInStatement:
      case ts.SyntaxKind.ForOfStatement:
      case ts.SyntaxKind.WhileStatement:
      case ts.SyntaxKind.DoStatement:
      case ts.SyntaxKind.CaseClause:
      case ts.SyntaxKind.CatchClause:
      case ts.SyntaxKind.ConditionalExpression:
        complexity++;
        break;
      case ts.SyntaxKind.BinaryExpression: {
        const op = (node as ts.BinaryExpression).operatorToken.kind;
        if (
          op === ts.SyntaxKind.AmpersandAmpersandToken ||
          op === ts.SyntaxKind.BarBarToken ||
          op === ts.SyntaxKind.QuestionQuestionToken
        ) {
          complexity++;
        }
        break;
      }
      default:
        break;
    }
    node.forEachChild((child) => {
      stack.push(child);
    });
  }
  return complexity;
}

function getScriptKind(filePath: string, language: Language): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (language === 'javascript') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function extractCalleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function pushTsSymbol(
  pctx: ParseContext,
  name: string,
  qualifiedName: string,
  kind: SymbolKind,
  node: ts.Node,
  exported: boolean,
  complexityNode?: ts.Node,
): void {
  if (!name) return;
  const { startLine, endLine } = getLineSpan(pctx.sf, node);
  pctx.symbols.push({
    filePath: pctx.filePath,
    name,
    qualifiedName,
    kind,
    exported,
    startLine,
    endLine,
    signature: getFirstLineSignature(pctx.sf, node),
    doc: extractLeadingJsDoc(pctx.sf, node),
    complexity: complexityNode ? computeComplexity(complexityNode) : 1,
    bodyHash: sha256Text(node.getText(pctx.sf)),
  });
}

function visitCallLike(
  pctx: ParseContext,
  node: ts.CallExpression | ts.NewExpression,
  scopeName: string | null,
): void {
  const line = pctx.sf.getLineAndCharacterOfPosition(node.getStart(pctx.sf)).line + 1;
  if (ts.isCallExpression(node)) {
    const firstArg = node.arguments[0];
    const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
    if ((isDynImport || isRequire) && firstArg && ts.isStringLiteral(firstArg)) {
      pctx.edges.push({
        sourceFile: pctx.filePath,
        sourceSymbol: scopeName,
        targetRaw: firstArg.text,
        targetFile: null,
        targetSymbol: null,
        kind: 'imports',
        line,
      });
      return;
    }
  }
  const callee = extractCalleeName(node.expression);
  if (callee) {
    pctx.edges.push({
      sourceFile: pctx.filePath,
      sourceSymbol: scopeName,
      targetRaw: callee,
      targetFile: null,
      targetSymbol: callee,
      kind: 'calls',
      line,
    });
  }
}

function visitClassNode(pctx: ParseContext, node: ts.ClassDeclaration): string | null {
  if (!node.name) return null;
  const clsName = node.name.text;
  pushTsSymbol(pctx, clsName, clsName, 'class', node, hasExportModifier(node));
  const line = pctx.sf.getLineAndCharacterOfPosition(node.getStart(pctx.sf)).line + 1;
  for (const hc of node.heritageClauses ?? []) {
    const edgeKind = hc.token === ts.SyntaxKind.ExtendsKeyword ? 'extends' : 'implements';
    for (const typeNode of hc.types) {
      const targetName = typeNode.expression.getText(pctx.sf);
      pctx.edges.push({
        sourceFile: pctx.filePath,
        sourceSymbol: clsName,
        targetRaw: targetName,
        targetFile: null,
        targetSymbol: targetName,
        kind: edgeKind,
        line,
      });
    }
  }
  return clsName;
}

function visitVariableStatement(
  pctx: ParseContext,
  node: ts.VariableStatement,
  fallbackScope: string | null,
): string | null {
  const exported = hasExportModifier(node);
  let nextScope = fallbackScope;
  for (const decl of node.declarationList.declarations) {
    if (!ts.isIdentifier(decl.name)) continue;
    const vName = decl.name.text;
    const init = decl.initializer;
    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
      pushTsSymbol(pctx, vName, vName, 'function', node, exported, init.body ?? init);
      nextScope = vName;
    } else if (exported) {
      pushTsSymbol(pctx, vName, vName, 'variable', node, true);
    }
  }
  return nextScope;
}

function visitTsNode(
  pctx: ParseContext,
  frame: AstFrame,
): { nextScope: string | null; nextClass: string | null } {
  const { node, scopeName, className } = frame;
  let nextScope = scopeName;
  let nextClass = className;

  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    const line = pctx.sf.getLineAndCharacterOfPosition(node.getStart(pctx.sf)).line + 1;
    pctx.edges.push({
      sourceFile: pctx.filePath,
      sourceSymbol: null,
      targetRaw: node.moduleSpecifier.text,
      targetFile: null,
      targetSymbol: null,
      kind: 'imports',
      line,
    });
  } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
    const line = pctx.sf.getLineAndCharacterOfPosition(node.getStart(pctx.sf)).line + 1;
    pctx.edges.push({
      sourceFile: pctx.filePath,
      sourceSymbol: null,
      targetRaw: node.moduleSpecifier.text,
      targetFile: null,
      targetSymbol: null,
      kind: 'reexports',
      line,
    });
  } else if (ts.isFunctionDeclaration(node) && node.name) {
    pushTsSymbol(pctx, node.name.text, node.name.text, 'function', node, hasExportModifier(node), node.body ?? node);
    nextScope = node.name.text;
  } else if (ts.isClassDeclaration(node)) {
    const clsName = visitClassNode(pctx, node);
    if (clsName) {
      nextClass = clsName;
      nextScope = clsName;
    }
  } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
    const mName = node.name.text;
    const qName = className ? `${className}.${mName}` : mName;
    pushTsSymbol(pctx, mName, qName, 'method', node, false, node.body ?? node);
    nextScope = qName;
  } else if (ts.isInterfaceDeclaration(node)) {
    pushTsSymbol(pctx, node.name.text, node.name.text, 'interface', node, hasExportModifier(node));
  } else if (ts.isTypeAliasDeclaration(node)) {
    pushTsSymbol(pctx, node.name.text, node.name.text, 'type', node, hasExportModifier(node));
  } else if (ts.isEnumDeclaration(node)) {
    pushTsSymbol(pctx, node.name.text, node.name.text, 'enum', node, hasExportModifier(node));
  } else if (ts.isVariableStatement(node)) {
    nextScope = visitVariableStatement(pctx, node, scopeName);
  } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
    visitCallLike(pctx, node, scopeName);
  }

  return { nextScope, nextClass };
}

export function parseTypeScriptFile(
  filePath: string,
  content: string,
  language: Language,
): TypeScriptParseResult {
  const clean = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const sf = ts.createSourceFile(
    filePath,
    clean,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(filePath, language),
  );

  const pctx: ParseContext = { sf, filePath, symbols: [], edges: [] };
  const stack: AstFrame[] = [{ node: sf, scopeName: null, className: null }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { nextScope, nextClass } = visitTsNode(pctx, frame);
    const children: AstFrame[] = [];
    frame.node.forEachChild((child) => {
      children.push({ node: child, scopeName: nextScope, className: nextClass });
    });
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!);
    }
  }

  return { symbols: pctx.symbols, edges: pctx.edges };
}
