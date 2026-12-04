const FTS_KEYWORDS = new Set(['AND', 'OR', 'NOT', 'NEAR']);

/**
 * Splits camelCase, PascalCase, and snake_case identifiers into space-separated subwords
 * so FTS5 `unicode61` can match mid-identifier queries like "Tarjan" inside "computeTarjanScc".
 */
export function expandIdentifierTokens(text: string): string {
  if (!text) return '';
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Converts arbitrary user query text into a safe FTS5 MATCH expression.
 * Neutralizes FTS5 syntax bombs (unbalanced quotes, colons, hyphens, operators, NEAR/N, etc.).
 * Returns null if no valid search tokens remain.
 */
export function buildSafeFtsQuery(rawQuery: string): string | null {
  if (typeof rawQuery !== 'string') {
    return null;
  }
  const bounded = rawQuery.slice(0, 512);
  // Split camelCase/snake_case lightly while keeping primary tokens intact
  const rawTokens = bounded.match(/[A-Za-z0-9_]+/g) ?? [];
  const expanded: string[] = [];

  for (const tok of rawTokens) {
    if (!tok) continue;
    const upper = tok.toUpperCase();
    if (FTS_KEYWORDS.has(upper)) {
      // Quote reserved keywords if user searches for e.g. "not" or "or" as literal token
      expanded.push(`"${tok.toLowerCase()}"`);
    } else {
      expanded.push(`"${tok}"*`);
    }
    if (expanded.length >= 16) {
      break;
    }
  }

  if (expanded.length === 0) {
    return null;
  }
  // Use OR between quoted prefix tokens so multi-term natural queries recall gracefully,
  // while BM25 naturally ranks documents matching more terms much higher.
  return expanded.join(' OR ');
}
