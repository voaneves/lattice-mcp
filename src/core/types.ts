export type Language = 'typescript' | 'javascript' | 'python' | 'markdown' | 'json';

export type SymbolKind =
  | 'function'
  | 'method'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'variable'
  | 'module'
  | 'section'
  | 'property';

export type EdgeKind =
  | 'imports'
  | 'reexports'
  | 'calls'
  | 'extends'
  | 'implements'
  | 'doc_link'
  | 'mentions';

export type Severity = 'error' | 'warning' | 'info';

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface FileRecord {
  id?: number;
  path: string;
  language: Language;
  sha256: string;
  sizeBytes: number;
  lineCount: number;
  mtimeMs: number;
  indexedAt: string;
}

export interface SymbolRecord {
  id?: number;
  fileId: number;
  filePath: string;
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  exported: boolean;
  startLine: number;
  endLine: number;
  signature: string;
  doc: string;
  complexity: number;
  bodyHash: string;
}

export interface EdgeRecord {
  id?: number;
  sourceFile: string;
  sourceSymbol: string | null;
  targetRaw: string;
  targetFile: string | null;
  targetSymbol: string | null;
  kind: EdgeKind;
  line: number;
}

export interface ChunkRecord {
  id?: number;
  fileId: number;
  filePath: string;
  startLine: number;
  endLine: number;
  tokenEstimate: number;
  content: string;
}

export interface LayerRuleConfig {
  name: string;
  patterns: string[];
  allowedDependencies: string[];
}

export interface LatticeConfig {
  dbPath: string;
  include: string[];
  exclude: string[];
  maxFileSizeBytes: number;
  chunkMaxLines: number;
  guardrails: {
    maxCyclomaticComplexity: number;
    maxFileLines: number;
    maxFanOut: number;
    maxFanIn: number;
    detectCycles: boolean;
    detectDeadExports: boolean;
    detectSecrets: boolean;
    detectDocsDrift: boolean;
    entrypoints: string[];
  };
  layers: LayerRuleConfig[];
}

export interface Diagnostic {
  ruleId: string;
  category: 'architecture' | 'complexity' | 'dead-code' | 'security' | 'docs';
  severity: Severity;
  filePath: string;
  line: number;
  endLine?: number;
  message: string;
  suggestion?: string;
}

export interface AuditReport {
  generatedAt: string;
  rootDir: string;
  healthScore: number;
  grade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F';
  summary: {
    totalFiles: number;
    totalSymbols: number;
    totalEdges: number;
    errors: number;
    warnings: number;
    infos: number;
    cycleCount: number;
  };
  diagnostics: Diagnostic[];
}

export interface ImpactDependent {
  filePath: string;
  hop: number;
  reason: string;
  isTest: boolean;
  isEntrypoint: boolean;
}

export interface ImpactReport {
  target: string;
  resolvedFiles: string[];
  directDependents: ImpactDependent[];
  transitiveDependents: ImpactDependent[];
  affectedTests: string[];
  affectedEntrypoints: string[];
  affectedSymbols: Array<{ filePath: string; name: string; kind: SymbolKind; line: number }>;
  riskScore: number;
  riskLevel: RiskLevel;
}

export interface SearchHit {
  type: 'symbol' | 'chunk';
  symbolId?: number;
  filePath: string;
  name: string;
  qualifiedName: string;
  kind: SymbolKind | 'chunk';
  exported: boolean;
  startLine: number;
  endLine: number;
  signature: string;
  doc: string;
  score: number;
  scoreBreakdown: {
    bm25: number;
    exactBoost: number;
    prefixBoost: number;
    pageRankBoost: number;
    exportBoost: number;
  };
  snippet?: string;
}

export interface ContextBundleItem {
  filePath: string;
  symbolName: string;
  kind: SymbolKind | 'chunk';
  startLine: number;
  endLine: number;
  tokens: number;
  reason: string;
  relevance: number;
  content: string;
}

export interface ContextBundle {
  query: string;
  budgetTokens: number;
  usedTokens: number;
  omittedCount: number;
  includedItems: ContextBundleItem[];
  markdown: string;
}

export interface IndexStats {
  totalScanned: number;
  indexed: number;
  skipped: number;
  removed: number;
  errors: Array<{ filePath: string; message: string }>;
  durationMs: number;
}

export interface ParsedDocument {
  language: Language;
  lineCount: number;
  symbols: Array<Omit<SymbolRecord, 'id' | 'fileId'>>;
  edges: Array<Omit<EdgeRecord, 'id'>>;
  chunks: Array<Omit<ChunkRecord, 'id' | 'fileId'>>;
}
