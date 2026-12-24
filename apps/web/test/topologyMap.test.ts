import { describe, expect, it } from 'vitest';
import type { TopologyGraph } from '@ninedeploy/sdk';
import { areaOf, frame, pathThrough, planTopology, SIZE } from '../src/routes/topology/map.js';

const service = (id: number) => ({ id, name: `s${id}`, slug: `s${id}`, type: 'docker', status: 'running', image: null, port: 80, runtimeId: null, volumeMount: null });
const database = (id: number) => ({ id, name: `d${id}`, engine: 'postgres', status: 'running', host: null });
const graph = (over: Partial<TopologyGraph>): TopologyGraph => ({
  services: [], databases: [], attachments: [], domains: [], volumes: [], networks: [], gateway: { name: 'gw', network: 'n', running: true }, ...over,
});
const full = graph({
  services: [service(1), service(2), service(3), service(4)],
  databases: [database(1), database(2), database(3)],
  domains: [
    { id: 1, serviceId: 2, hostname: 'a.test', ssl: true }, { id: 2, serviceId: 2, hostname: 'b.test', ssl: true },
    { id: 3, serviceId: 2, hostname: 'c.test', ssl: true }, { id: 9, serviceId: 99, hostname: 'gone.test', ssl: true },
  ],
  attachments: [
    { id: 1, serviceId: 1, databaseId: 1, envAlias: 'A' }, { id: 2, serviceId: 2, databaseId: 1, envAlias: 'A' },
    { id: 3, serviceId: 2, databaseId: 1, envAlias: 'B' }, { id: 4, serviceId: 2, databaseId: 2, envAlias: 'C' }, { id: 5, serviceId: 1, databaseId: 77, envAlias: 'X' },
  ],
});

describe('the compact topology plan', () => {
  it('gives every service and database one place and never lets two of them touch', () => {
    const { places } = planTopology(full);
    expect(places.map((p) => p.id).sort()).toEqual(['address-1', 'address-2', 'address-3', 'database-1', 'database-2', 'database-3', 'service-1', 'service-2', 'service-3', 'service-4']);
    for (const a of places) {
      for (const b of places) {
        if (a.id >= b.id) continue;
        const apart = a.x + SIZE[a.kind].w <= b.x || b.x + SIZE[b.kind].w <= a.x || a.y + SIZE[a.kind].h <= b.y || b.y + SIZE[b.kind].h <= a.y;
        expect(apart, `${a.id} and ${b.id}`).toBe(true);
      }
    }
  });

  it('puts services with an address first and the unlinked ones below everything else', () => {
    const { places, aloneY } = planTopology(full);
    const y = (id: string) => places.find((p) => p.id === id)!.y;
    expect(y('service-2')).toBeLessThan(y('service-1'));
    for (const id of ['service-3', 'service-4', 'database-3']) expect(y(id)).toBeGreaterThan(aloneY!);
    for (const id of ['service-1', 'service-2', 'database-1', 'database-2']) expect(y(id)).toBeLessThan(aloneY!);
  });

  it('keeps services that share a database together', () => {
    const { places } = planTopology(graph({
      services: [1, 2, 3, 4].map(service), databases: [database(1), database(2)], domains: [1, 2, 3, 4].map((id) => ({ id, serviceId: id, hostname: `${id}.test`, ssl: true })),
      attachments: [[1, 1], [2, 2], [3, 1], [4, 2]].map(([serviceId, databaseId], id) => ({ id, serviceId: serviceId!, databaseId: databaseId!, envAlias: 'X' })),
    }));
    expect(places.filter((p) => p.kind === 'service').sort((a, b) => a.y - b.y).map((p) => p.refId)).toEqual([1, 3, 2, 4]);
  });

  it('draws one road for two variables that name the same database, and none to what is not in the graph', () => {
    expect(planTopology(full).roads.map((r) => r.id).sort()).toEqual(['road-address-1', 'road-address-2', 'road-address-3', 'road-database-1-1', 'road-database-2-1', 'road-database-2-2']);
  });

  it('holds every place inside the size it reports, also with only unlinked ones and with none', () => {
    for (const g of [full, graph({ services: [service(1), service(2), service(3), service(4)] }), graph({ databases: [database(1)] })]) {
      const plan = planTopology(g);
      for (const p of plan.places) {
        expect(p.x + SIZE[p.kind].w).toBeLessThanOrEqual(plan.width);
        expect(p.y + SIZE[p.kind].h).toBeLessThanOrEqual(plan.height);
        expect(p.y).toBeGreaterThanOrEqual(0);
      }
    }
    expect(planTopology(graph({}))).toMatchObject({ places: [], roads: [], height: 0, aloneY: null });
  });

  it('follows a pick up to its addresses and down to its databases, but not to its neighbours', () => {
    const { roads } = planTopology(full);
    const of = (id: string) => [...pathThrough(id, roads)].filter((x) => !x.startsWith('road')).sort();
    expect(of('database-1')).toEqual(['address-1', 'address-2', 'address-3', 'database-1', 'service-1', 'service-2']);
    expect(of('service-1')).toEqual(['database-1', 'service-1']);
    expect(of('address-1')).toEqual(['address-1', 'database-1', 'database-2', 'service-2']);
    expect(of('service-3')).toEqual(['service-3']);
  });
});

describe('the view of an area', () => {
  const box = { width: 1000, height: 600 };
  it('centres what fits and never blows a small one up', () => {
    const v = frame({ x: 100, y: 50, width: 200, height: 100 }, box);
    expect(v.zoom).toBe(1.15);
    expect((100 + 100) * v.zoom + v.x).toBeCloseTo(500);
    // Between the list over its top and the lower margin.
    expect((50 + 50) * v.zoom + v.y).toBeCloseTo((72 + 600 - 32) / 2);
  });

  it('stays readable and starts at the top when it does not fit', () => {
    const v = frame({ x: 0, y: 200, width: 940, height: 6000 }, box);
    expect(v.zoom).toBe(0.72);
    expect(200 * v.zoom + v.y).toBe(72);
    // With something that matters in it, that is what stands in the middle.
    const pick = frame({ x: 0, y: 200, width: 3000, height: 6000 }, box, { x: 400, y: 3000, width: 200, height: 100 });
    expect(500 * pick.zoom + pick.x).toBeCloseTo(500);
    expect(3050 * pick.zoom + pick.y).toBeCloseTo(300);
  });

  it('the area of some places is the smallest that holds them', () => {
    const { places } = planTopology(full);
    const one = places.find((p) => p.id === 'service-2')!;
    expect(areaOf([one])).toEqual({ x: one.x, y: one.y, width: SIZE.service.w, height: SIZE.service.h });
    const all = areaOf(places);
    for (const p of places) expect(p.x + SIZE[p.kind].w).toBeLessThanOrEqual(all.x + all.width);
  });
});
