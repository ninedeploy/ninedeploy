import { describe, expect, it } from 'vitest';
import { levelsFor, pathOf, planYard, pointOn, spreadNames, type YardNode } from '../src/scene/yardLayout.js';

const nodes = (services: number, databases = 0): YardNode[] => [
  ...Array.from({ length: services }, (_, i): YardNode => ({ key: `s${i}`, kind: 'service', state: 'live', levels: 1 })),
  ...Array.from({ length: databases }, (_, i): YardNode => ({ key: `d${i}`, kind: 'database', state: 'live', levels: 1 })),
];

describe('the yard plan', () => {
  it('stacks a container more each time the memory grows fourfold, never above four', () => {
    expect([null, 0, 63, 64, 255, 256, 1024, 100_000].map(levelsFor)).toEqual([1, 1, 1, 2, 2, 3, 4, 4]);
  });

  it.each([[1, 0], [6, 2], [7, 0], [23, 9], [60, 0]])('gives %i services and %i databases a bay each, databases behind, the gate in front', (services, databases) => {
    const all = nodes(services, databases);
    const { spots, gate } = planYard(all);
    expect(new Set([...spots.values()].map((s) => `${s.x},${s.z}`)).size).toBe(all.length);
    const depth = (kind: string) => all.filter((n) => n.kind === kind).map((n) => spots.get(n.key)!.z);
    if (databases > 0) expect(Math.max(...depth('database'))).toBeLessThan(Math.min(...depth('service')));
    expect(gate.z).toBeGreaterThan(Math.max(...[...spots.values()].map((s) => s.z)));
  });

  it('an empty yard still has a gate', () => {
    expect(planYard([]).spots.size).toBe(0);
    expect(planYard([]).rows).toBe(1);
  });

  it('a link turns only at right angles and ends at its target', () => {
    const path = pathOf({ x: 0, z: 6 }, { x: 4, z: 0 });
    for (let i = 1; i < path.length; i++) expect(path[i]!.x === path[i - 1]!.x || path[i]!.z === path[i - 1]!.z).toBe(true);
    expect(pointOn(path, 0)).toMatchObject({ x: 0, z: 6, alongX: false });
    expect(pointOn(path, 1)).toMatchObject({ x: 4, z: 0 });
    expect(pointOn(path, 0.6).alongX).toBe(true);
    expect(pathOf({ x: 1, z: 3 }, { x: 1, z: 0 })).toHaveLength(2);
    expect(pointOn([{ x: 2, z: 2 }], 0.5)).toEqual({ x: 2, z: 2, alongX: false });
    expect(pointOn([{ x: 2, z: 2 }, { x: 2, z: 2 }], 0.5)).toMatchObject({ x: 2, z: 2 });
  });
});

describe('the names above the yard', () => {
  const name = (key: string, x: number, y: number, width = 80) => ({ key, x, y, width });

  it('leaves names alone that do not touch', () => {
    expect([...spreadNames([name('a', 0, 100), name('b', 200, 100), name('c', 0, 40)])]).toEqual(expect.arrayContaining([['a', 100], ['b', 100], ['c', 40]]));
  });

  it('moves the name behind up, over every name it would cover', () => {
    const names = [name('back', 10, 98), name('front', 0, 100), name('third', 20, 90), name('far', 30, 60)];
    const heights = spreadNames(names);
    expect(heights.get('front')).toBe(100);
    const rows = [...heights.values()].sort((a, b) => b - a);
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1]! - rows[i]!).toBeGreaterThanOrEqual(26);
  });
});
