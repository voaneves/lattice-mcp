import fs from 'node:fs';
import { resolveSafePath } from '../../core/security.js';
import type { Diagnostic, FileRecord } from '../../core/types.js';

const PLACEHOLDER_RE = /(example|sample|dummy|placeholder|test|fake|changeme|your[_-]?key|xxxx)/i;

// Linear-time deterministic secret patterns (no nested quantifiers / catastrophic backtracking)
const KNOWN_SECRET_PATTERNS: Array<{ id: string; label: string; regex: RegExp }> = [
  { id: 'aws-key', label: 'AWS Access Key ID', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'gh-token', label: 'GitHub Token', regex: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,64}\b/ },
  { id: 'gh-pat', label: 'GitHub Fine-Grained PAT', regex: /\bgithub_pat_[A-Za-z0-9_]{20,90}\b/ },
  { id: 'pem-key', label: 'Private Key Block', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

const ASSIGNMENT_RE =
  /(?:api_?key|secret|token|password|private_?key|auth_?key)\s*[:=]\s*["']([A-Za-z0-9+/=_-]{20,120})["']/i;

export function shannonEntropy(input: string): number {
  if (!input) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = input.length;
  for (const c of counts.values()) {
    const p = c / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export function scanContentForSecrets(filePath: string, content: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const rawLine = lines[i]!;
    // Bound line scan length to 4KB to guarantee <1ms even on minified lines
    const line = rawLine.length > 4096 ? rawLine.slice(0, 4096) : rawLine;
    const prevLine = i > 0 ? lines[i - 1]! : '';

    if (line.includes('lattice-ignore') || prevLine.includes('lattice-ignore-next-line')) {
      continue;
    }

    let matchedKnown = false;
    for (const pat of KNOWN_SECRET_PATTERNS) {
      if (pat.regex.test(line)) {
        matchedKnown = true;
        diagnostics.push({
          ruleId: 'lattice/no-hardcoded-secrets',
          category: 'security',
          severity: 'error',
          filePath,
          line: lineNo,
          message: `Potential ${pat.label} detected (${pat.id}).`,
          suggestion: 'Move credentials to environment variables or a secret manager; use `// lattice-ignore-next-line` only for synthetic fixtures.',
        });
      }
    }

    if (!matchedKnown) {
      const assign = ASSIGNMENT_RE.exec(line);
      if (assign) {
        const candidate = assign[1]!;
        if (!PLACEHOLDER_RE.test(candidate) && shannonEntropy(candidate) > 3.8) {
          diagnostics.push({
            ruleId: 'lattice/no-high-entropy-secret',
            category: 'security',
            severity: 'warning',
            filePath,
            line: lineNo,
            message: 'High-entropy credential literal assigned in source code.',
            suggestion: 'Load secrets dynamically from process.env / secret store.',
          });
        }
      }
    }

    if (/\beval\s*\(|new\s+Function\s*\(/.test(line) && !filePath.includes('.test.')) {
      diagnostics.push({
        ruleId: 'lattice/no-dynamic-eval',
        category: 'security',
        severity: 'warning',
        filePath,
        line: lineNo,
        message: 'Dynamic code execution sink (`eval` or `new Function`) detected.',
        suggestion: 'Replace dynamic evaluation with safe declarative parsing or explicit dispatch.',
      });
    }
  }

  return diagnostics;
}

export function checkSecretsRule(rootDir: string, files: FileRecord[]): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const f of files) {
    if (f.language === 'markdown') continue;
    try {
      const abs = resolveSafePath(rootDir, f.path, { mustExist: true });
      const content = fs.readFileSync(abs, 'utf8');
      diagnostics.push(...scanContentForSecrets(f.path, content));
    } catch {
      // Skip unreadable files cleanly
    }
  }
  return diagnostics;
}
