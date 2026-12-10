import type { KinshipPathStepKind } from '@kashyap/contracts';

/** Bounds for one path search (KIN-04). The depth bound equals the relatives-distance maximum. */
export const KINSHIP_PATH_MAX_DEPTH = 12;
export const KINSHIP_PATH_MAX_NODES = 5000;
export const KINSHIP_PATH_MAX_ALTERNATES = 3;
/** Alternates may be up to this many hops longer than the shortest path. */
const ALTERNATE_EXTRA_HOPS = 2;
/** Hard cap on partial paths examined while enumerating alternates, so a dense graph cannot run away. */
const ENUMERATION_BUDGET = 20000;

export interface PathEdge { a: string; b: string; kind: KinshipPathStepKind }
export interface RawPath { nodes: string[]; steps: KinshipPathStepKind[] }

/** parent/child hops are preferred over spouse hops when two shortest paths tie. */
const KIND_RANK: Record<KinshipPathStepKind, number> = { parent: 0, child: 1, spouse: 2 };

type Adjacent = { to: string; kind: KinshipPathStepKind };

function buildAdjacency(edges: readonly PathEdge[]): Map<string, Adjacent[]> {
  const adjacency = new Map<string, Adjacent[]>();
  const seen = new Set<string>();
  for (const e of edges) {
    const key = `${e.a}|${e.b}|${e.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let list = adjacency.get(e.a);
    if (!list) adjacency.set(e.a, (list = []));
    list.push({ to: e.b, kind: e.kind });
  }
  for (const list of adjacency.values()) list.sort((x, y) => KIND_RANK[x.kind] - KIND_RANK[y.kind] || (x.to < y.to ? -1 : x.to > y.to ? 1 : 0));
  return adjacency;
}

/** Breadth-first hop counts from `origin`, bounded by depth and node count. */
function hopCounts(adjacency: Map<string, Adjacent[]>, origin: string, maxDepth: number, maxNodes: number): Map<string, number> {
  const dist = new Map<string, number>([[origin, 0]]);
  let frontier = [origin];
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const { to } of adjacency.get(id) ?? []) {
        if (dist.has(to)) continue;
        if (dist.size >= maxNodes) return dist;
        dist.set(to, depth);
        next.push(to);
      }
    }
    frontier = next;
  }
  return dist;
}

function compare(x: RawPath, y: RawPath): number {
  if (x.steps.length !== y.steps.length) return x.steps.length - y.steps.length;
  for (let i = 0; i < x.steps.length; i++) {
    if (x.steps[i] !== y.steps[i]) return KIND_RANK[x.steps[i]] - KIND_RANK[y.steps[i]];
    if (x.nodes[i + 1] !== y.nodes[i + 1]) return x.nodes[i + 1] < y.nodes[i + 1] ? -1 : 1;
  }
  return 0;
}

/**
 * Deterministic kinship paths over verified edges the caller already filtered. Pure and side-effect free.
 * Canonical path: fewest hops; ties broken step by step by kind (parent, child, spouse) and then by person id.
 * Alternates (`maxAlternates` > 0): other simple paths up to two hops longer, in the same total order.
 * Returns null when the target is unreachable within the bounds. An origin equal to the target is a zero-hop path.
 */
export function findKinshipPaths(
  edges: readonly PathEdge[],
  origin: string,
  target: string,
  opts: { maxDepth?: number; maxNodes?: number; maxAlternates?: number } = {},
): { canonical: RawPath; alternates: RawPath[] } | null {
  const maxDepth = opts.maxDepth ?? KINSHIP_PATH_MAX_DEPTH;
  const maxNodes = opts.maxNodes ?? KINSHIP_PATH_MAX_NODES;
  const maxAlternates = Math.min(opts.maxAlternates ?? 0, KINSHIP_PATH_MAX_ALTERNATES);
  if (origin === target) return { canonical: { nodes: [origin], steps: [] }, alternates: [] };

  const adjacency = buildAdjacency(edges);
  const fromOrigin = hopCounts(adjacency, origin, maxDepth, maxNodes);
  const shortest = fromOrigin.get(target);
  if (shortest === undefined) return null;
  // Edges are stored in both directions, so hop counts from the target equal hop counts to it.
  const toTarget = hopCounts(adjacency, target, maxDepth, maxNodes);

  const limit = Math.min(maxDepth, shortest + (maxAlternates > 0 ? ALTERNATE_EXTRA_HOPS : 0));
  const found: RawPath[] = [];
  let budget = ENUMERATION_BUDGET;
  const nodes = [origin];
  const steps: KinshipPathStepKind[] = [];
  const onPath = new Set([origin]);
  const wanted = maxAlternates > 0 ? Infinity : 1;

  const walk = (id: string): void => {
    if (budget-- <= 0) return;
    if (id === target) { found.push({ nodes: [...nodes], steps: [...steps] }); return; }
    for (const { to, kind } of adjacency.get(id) ?? []) {
      if (onPath.has(to)) continue;
      const remaining = toTarget.get(to);
      if (remaining === undefined || steps.length + 1 + remaining > limit) continue;
      nodes.push(to); steps.push(kind); onPath.add(to);
      walk(to);
      nodes.pop(); steps.pop(); onPath.delete(to);
      if (budget <= 0) return;
      // Without alternates the first shortest path in canonical order is final: stop after it.
      if (wanted === 1 && found.length >= 1 && found[0].steps.length === shortest) return;
    }
  };
  walk(origin);

  found.sort(compare);
  const canonical = found.find((p) => p.steps.length === shortest) ?? found[0];
  if (!canonical) return null;
  const alternates = found.filter((p) => p !== canonical).slice(0, maxAlternates);
  return { canonical, alternates };
}
