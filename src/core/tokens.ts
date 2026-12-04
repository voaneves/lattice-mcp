/**
 * Deterministic, code-aware token estimator without requiring external tokenizer tables.
 * Splits identifiers, numbers, and punctuation/whitespace runs to approximate BPE token count.
 */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  const len = text.length;
  // Fast deterministic word/symbol scan
  const chunks = text.match(/[A-Za-z0-9_]+|[^\sA-Za-z0-9_]+/g);
  if (!chunks) {
    return Math.ceil(len / 4);
  }
  let count = 0;
  for (const chunk of chunks) {
    if (/^[A-Za-z0-9_]+$/.test(chunk)) {
      count += Math.max(1, Math.ceil(chunk.length / 4));
    } else {
      count += Math.max(1, Math.ceil(chunk.length / 2));
    }
  }
  return count;
}
