import { computeRiskWeight, type GraphNode } from '@core/math.js';
export { computeRiskWeight } from '../core/math.js';

/**
 * Service that evaluates module impact.
 */
export class ImpactService {
  evaluate(node: GraphNode, hops: number): number {
    if (hops > 3 && node.score > 0.5) {
      return computeRiskWeight(hops, true);
    }
    return computeRiskWeight(hops, false);
  }
}
