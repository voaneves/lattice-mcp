/**
 * Computes weighted risk multiplier.
 */
export function computeRiskWeight(hops: number, isEntrypoint: boolean): number {
  if (hops <= 0) {
    return 0;
  }
  const base = hops === 1 ? 10 : 5;
  return isEntrypoint ? base * 2 : base;
}

export interface GraphNode {
  id: string;
  score: number;
}
