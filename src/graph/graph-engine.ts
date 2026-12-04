import type { EdgeRecord, FileRecord } from '../core/types.js';

export interface FileGraphNode {
  path: string;
  language: string;
  lineCount: number;
  fanIn: number;
  fanOut: number;
  pageRank: number;
}

export interface GraphShortestPath {
  found: boolean;
  from: string;
  to: string;
  hops: number;
  nodes: string[];
  edges: Array<{ from: string; to: string; kind: string; line: number }>;
}

export interface DependencyGraph {
  nodes: string[];
  nodeInfo: Map<string, FileGraphNode>;
  outAdj: Map<string, Set<string>>;
  inAdj: Map<string, Set<string>>;
  rawEdges: EdgeRecord[];
  cycles: string[][];
  cycleNodeSet: Set<string>;
}

/**
 * Builds directed dependency graph across indexed files, runs iterative Tarjan SCC
 * and damped PageRank (d = 0.85, 25 iterations).
 */
export function buildDependencyGraph(files: FileRecord[], edges: EdgeRecord[]): DependencyGraph {
  const nodes = files.map((f) => f.path).sort();
  const nodeSet = new Set(nodes);
  const outAdj = new Map<string, Set<string>>();
  const inAdj = new Map<string, Set<string>>();

  for (const n of nodes) {
    outAdj.set(n, new Set());
    inAdj.set(n, new Set());
  }

  const fileEdges: EdgeRecord[] = [];
  for (const e of edges) {
    if (
      (e.kind === 'imports' || e.kind === 'reexports') &&
      e.targetFile &&
      nodeSet.has(e.sourceFile) &&
      nodeSet.has(e.targetFile)
    ) {
      outAdj.get(e.sourceFile)!.add(e.targetFile);
      inAdj.get(e.targetFile)!.add(e.sourceFile);
      fileEdges.push(e);
    }
  }

  const cycles = findStronglyConnectedCycles(nodes, outAdj);
  const cycleNodeSet = new Set<string>();
  for (const c of cycles) {
    for (const n of c) cycleNodeSet.add(n);
  }

  const ranks = computePageRank(nodes, outAdj, inAdj);
  const nodeInfo = new Map<string, FileGraphNode>();
  for (const f of files) {
    nodeInfo.set(f.path, {
      path: f.path,
      language: f.language,
      lineCount: f.lineCount,
      fanIn: inAdj.get(f.path)?.size ?? 0,
      fanOut: outAdj.get(f.path)?.size ?? 0,
      pageRank: ranks.get(f.path) ?? 0,
    });
  }

  return {
    nodes,
    nodeInfo,
    outAdj,
    inAdj,
    rawEdges: fileEdges,
    cycles,
    cycleNodeSet,
  };
}

/**
 * Iterative Tarjan Strongly Connected Components algorithm.
 * Completely immune to call stack overflow on arbitrarily deep dependency chains.
 */
export function findStronglyConnectedCycles(
  nodes: string[],
  outAdj: Map<string, Set<string>>,
): string[][] {
  let currentIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const tarjanStack: string[] = [];
  const sccs: string[][] = [];

  interface CallFrame {
    node: string;
    neighbors: string[];
    neighborIdx: number;
  }

  for (const startNode of nodes) {
    if (indices.has(startNode)) continue;

    const callStack: CallFrame[] = [
      {
        node: startNode,
        neighbors: [...(outAdj.get(startNode) ?? [])].sort(),
        neighborIdx: 0,
      },
    ];
    indices.set(startNode, currentIndex);
    lowlink.set(startNode, currentIndex);
    currentIndex++;
    tarjanStack.push(startNode);
    onStack.add(startNode);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]!;
      const v = frame.node;

      if (frame.neighborIdx < frame.neighbors.length) {
        const w = frame.neighbors[frame.neighborIdx]!;
        frame.neighborIdx++;

        if (!indices.has(w)) {
          indices.set(w, currentIndex);
          lowlink.set(w, currentIndex);
          currentIndex++;
          tarjanStack.push(w);
          onStack.add(w);
          callStack.push({
            node: w,
            neighbors: [...(outAdj.get(w) ?? [])].sort(),
            neighborIdx: 0,
          });
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1]!.node;
          lowlink.set(parent, Math.min(lowlink.get(parent)!, lowlink.get(v)!));
        }

        if (lowlink.get(v) === indices.get(v)) {
          const component: string[] = [];
          while (tarjanStack.length > 0) {
            const w = tarjanStack.pop()!;
            onStack.delete(w);
            component.push(w);
            if (w === v) break;
          }
          // A component is a cycle if size > 1 OR it has a self-loop
          if (component.length > 1 || (component.length === 1 && outAdj.get(v)?.has(v))) {
            sccs.push(component.reverse());
          }
        }
      }
    }
  }

  return sccs;
}

/**
 * Damped PageRank over the dependency graph.
 * Computes centrality of imported modules by inverting import direction?
 * Wait: if A imports B, B is depended upon by A -> B has higher authority/hub centrality!
 * We pass `inAdj` as incoming citations (A -> B means B receives rank from A).
 */
export function computePageRank(
  nodes: string[],
  outAdj: Map<string, Set<string>>,
  inAdj: Map<string, Set<string>>,
  damping = 0.85,
  iterations = 25,
): Map<string, number> {
  const n = nodes.length;
  const ranks = new Map<string, number>();
  if (n === 0) return ranks;

  const init = 1 / n;
  for (const node of nodes) {
    ranks.set(node, init);
  }

  for (let iter = 0; iter < iterations; iter++) {
    let danglingSum = 0;
    for (const node of nodes) {
      if ((outAdj.get(node)?.size ?? 0) === 0) {
        danglingSum += ranks.get(node)!;
      }
    }

    const next = new Map<string, number>();
    const base = (1 - damping) / n + (damping * danglingSum) / n;
    for (const node of nodes) {
      let sum = 0;
      const callers = inAdj.get(node);
      if (callers) {
        for (const src of callers) {
          const outDeg = outAdj.get(src)?.size ?? 0;
          if (outDeg > 0) {
            sum += ranks.get(src)! / outDeg;
          }
        }
      }
      next.set(node, base + damping * sum);
    }

    for (const [k, v] of next) {
      ranks.set(k, v);
    }
  }

  // Normalize to [0, 1] relative to max rank for intuitive scoring
  let maxRank = 0;
  for (const v of ranks.values()) {
    if (v > maxRank) maxRank = v;
  }
  if (maxRank > 0) {
    for (const [k, v] of ranks) {
      ranks.set(k, Number((v / maxRank).toFixed(6)));
    }
  }

  return ranks;
}

/**
 * BFS shortest path between two repository files.
 */
export function findShortestPath(
  graph: DependencyGraph,
  fromFile: string,
  toFile: string,
  maxDepth = 20,
): GraphShortestPath {
  if (!graph.nodeInfo.has(fromFile) || !graph.nodeInfo.has(toFile)) {
    return { found: false, from: fromFile, to: toFile, hops: -1, nodes: [], edges: [] };
  }
  if (fromFile === toFile) {
    return { found: true, from: fromFile, to: toFile, hops: 0, nodes: [fromFile], edges: [] };
  }

  const visited = new Set<string>([fromFile]);
  const parent = new Map<string, string>();
  const depthMap = new Map<string, number>([[fromFile, 0]]);
  const queue: string[] = [fromFile];
  let head = 0;

  while (head < queue.length) {
    const curr = queue[head++]!;
    const depth = depthMap.get(curr)!;
    if (depth >= maxDepth) continue;

    const neighbors = [...(graph.outAdj.get(curr) ?? [])].sort();
    for (const nxt of neighbors) {
      if (visited.has(nxt)) continue;
      visited.add(nxt);
      parent.set(nxt, curr);
      depthMap.set(nxt, depth + 1);
      if (nxt === toFile) {
        const pathNodes: string[] = [toFile];
        let cursor = toFile;
        while (parent.has(cursor)) {
          cursor = parent.get(cursor)!;
          pathNodes.push(cursor);
        }
        pathNodes.reverse();
        const edgeList: GraphShortestPath['edges'] = [];
        for (let i = 0; i < pathNodes.length - 1; i++) {
          const u = pathNodes[i]!;
          const v = pathNodes[i + 1]!;
          const match = graph.rawEdges.find((e) => e.sourceFile === u && e.targetFile === v);
          edgeList.push({
            from: u,
            to: v,
            kind: match?.kind ?? 'imports',
            line: match?.line ?? 1,
          });
        }
        return {
          found: true,
          from: fromFile,
          to: toFile,
          hops: pathNodes.length - 1,
          nodes: pathNodes,
          edges: edgeList,
        };
      }
      queue.push(nxt);
    }
  }

  return { found: false, from: fromFile, to: toFile, hops: -1, nodes: [], edges: [] };
}
