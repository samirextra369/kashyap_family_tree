import { findKinshipPaths, PathEdge } from '../src/modules/genealogy/kinship-path';

/** KIN-04 path algorithm. Fictional ids. Edges are given in both directions, as the SQL produces them. */
const link = (parent: string, child: string): PathEdge[] => [
  { a: parent, b: child, kind: 'child' },
  { a: child, b: parent, kind: 'parent' },
];
const wed = (x: string, y: string): PathEdge[] => [{ a: x, b: y, kind: 'spouse' }, { a: y, b: x, kind: 'spouse' }];

describe('findKinshipPaths (KIN-04)', () => {
  it('finds the shortest path with neutral steps through a common parent', () => {
    const edges = [...link('p', 'a'), ...link('p', 'b')];
    const r = findKinshipPaths(edges, 'a', 'b')!;
    expect(r.canonical).toEqual({ nodes: ['a', 'p', 'b'], steps: ['parent', 'child'] });
  });

  it('uses a spouse hop', () => {
    const edges = [...link('p', 'a'), ...wed('a', 'w')];
    expect(findKinshipPaths(edges, 'w', 'p')!.canonical).toEqual({ nodes: ['w', 'a', 'p'], steps: ['spouse', 'parent'] });
  });

  it('is deterministic regardless of edge order, and breaks ties by kind then id', () => {
    // Two 2-hop routes a -> b: via parent "m" (parent, child) and via spouse "s" (spouse, spouse).
    const edges = [...wed('a', 's'), ...wed('s', 'b'), ...link('n', 'a'), ...link('n', 'b'), ...link('m', 'a'), ...link('m', 'b')];
    const one = findKinshipPaths(edges, 'a', 'b')!.canonical;
    const two = findKinshipPaths([...edges].reverse(), 'a', 'b')!.canonical;
    expect(two).toEqual(one);
    expect(one.nodes).toEqual(['a', 'm', 'b']); // parent/child over spouse, then lowest id
    expect(one.steps).toEqual(['parent', 'child']);
  });

  it('prefers parent/child hops over spouse hops at equal length', () => {
    const edges = [...wed('a', 'a1'), ...wed('a1', 'b'), ...link('z', 'a'), ...link('z', 'b')];
    expect(findKinshipPaths(edges, 'a', 'b')!.canonical.steps).toEqual(['parent', 'child']);
  });

  it('returns a zero-hop path for the same person', () => {
    expect(findKinshipPaths([], 'a', 'a')!.canonical).toEqual({ nodes: ['a'], steps: [] });
  });

  it('returns null when unreachable', () => {
    expect(findKinshipPaths(link('p', 'a'), 'a', 'x')).toBeNull();
  });

  it('honours the depth bound', () => {
    const chain = ['n0', 'n1', 'n2', 'n3', 'n4'];
    const edges = chain.slice(1).flatMap((c, i) => link(chain[i], c));
    expect(findKinshipPaths(edges, 'n0', 'n4', { maxDepth: 3 })).toBeNull();
    expect(findKinshipPaths(edges, 'n0', 'n4', { maxDepth: 4 })!.canonical.steps).toHaveLength(4);
  });

  it('honours the node bound', () => {
    const chain = ['n0', 'n1', 'n2', 'n3'];
    const edges = chain.slice(1).flatMap((c, i) => link(chain[i], c));
    expect(findKinshipPaths(edges, 'n0', 'n3', { maxNodes: 3 })).toBeNull();
  });

  it('ignores edges the caller did not supply (archived or unverified edges are filtered upstream)', () => {
    // The only a-b route runs through an edge that is absent from the verified set: no path.
    expect(findKinshipPaths([...link('p', 'a')], 'a', 'b')).toBeNull();
  });

  it('returns up to 3 alternates in total order, none equal to the canonical path, only with maxAlternates', () => {
    const edges = [...link('p', 'a'), ...link('p', 'b'), ...link('q', 'a'), ...link('q', 'b'), ...wed('a', 'b'), ...link('r', 'a'), ...link('r', 'b'), ...link('s', 'a'), ...link('s', 'b')];
    expect(findKinshipPaths(edges, 'a', 'b')!.alternates).toEqual([]);
    const r = findKinshipPaths(edges, 'a', 'b', { maxAlternates: 10 })!;
    expect(r.canonical.nodes).toEqual(['a', 'b']); // direct spouse hop is the only 1-hop route
    expect(r.alternates).toHaveLength(3);
    expect(r.alternates.map((p) => p.nodes[1])).toEqual(['p', 'q', 'r']);
    expect(r.alternates.every((p) => p.nodes.join() !== r.canonical.nodes.join())).toBe(true);
  });

  it('never repeats a person within one path', () => {
    const edges = [...link('p', 'a'), ...link('p', 'b'), ...wed('a', 'b')];
    const r = findKinshipPaths(edges, 'a', 'b', { maxAlternates: 3 })!;
    for (const p of [r.canonical, ...r.alternates]) expect(new Set(p.nodes).size).toBe(p.nodes.length);
  });
});
