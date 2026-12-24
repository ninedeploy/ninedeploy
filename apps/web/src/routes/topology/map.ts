import type { TopologyGraph } from '@ninedeploy/sdk';

/**
 * The compact topology as a plan: addresses on the left, the services they
 * reach in the middle, the databases those use on the right. What is linked to
 * nothing stands in rows below, so it does not stretch the picture.
 */
export type PlaceKind = 'address' | 'service' | 'database';
export interface Place { id: string; kind: PlaceKind; refId: number; x: number; y: number }
export interface Road { id: string; from: string; to: string }
export interface TopologyPlan { places: Place[]; roads: Road[]; width: number; height: number; /** Where the unlinked ones start; null when there are none. */ aloneY: number | null }

export const SIZE: Record<PlaceKind, { w: number; h: number }> = {
  address: { w: 230, h: 44 },
  service: { w: 250, h: 70 },
  database: { w: 230, h: 70 },
};
const COLUMN: Record<PlaceKind, number> = { address: 0, service: 340, database: 710 };
const WIDTH = COLUMN.database + SIZE.database.w;
const ROW_GAP = 26;
const ADDRESS_GAP = 10;
const ALONE_COLUMNS = 3;

export function planTopology(graph: TopologyGraph): TopologyPlan {
  const places: Place[] = [];
  const roads: Road[] = [];
  const serviceIds = new Set(graph.services.map((s) => s.id));
  const databaseIds = new Set(graph.databases.map((d) => d.id));
  const domains = graph.domains.filter((d) => serviceIds.has(d.serviceId));
  const uses = graph.attachments.filter((a) => serviceIds.has(a.serviceId) && databaseIds.has(a.databaseId));
  const reached = new Set(domains.map((d) => d.serviceId));
  const linked = graph.services.filter((s) => reached.has(s.id) || uses.some((a) => a.serviceId === s.id));
  // Services with an address first: that is where a visitor starts reading. Each is
  // followed by the ones that share a database with it, so roads stay short.
  const rows: typeof linked = [];
  const partners = (id: number) => {
    const own = new Set(uses.filter((a) => a.serviceId === id).map((a) => a.databaseId));
    return new Set(uses.filter((a) => own.has(a.databaseId)).map((a) => a.serviceId));
  };
  const placed = new Set<number>();
  for (const s of [...linked.filter((x) => reached.has(x.id)), ...linked.filter((x) => !reached.has(x.id))]) {
    if (placed.has(s.id)) continue;
    const together = partners(s.id);
    for (const next of [s, ...linked.filter((x) => x.id !== s.id && together.has(x.id))]) {
      if (placed.has(next.id)) continue;
      placed.add(next.id);
      rows.push(next);
    }
  }

  let y = 0;
  const middle = new Map<number, number>();
  for (const s of rows) {
    const own = domains.filter((d) => d.serviceId === s.id);
    const stack = own.length * SIZE.address.h + Math.max(0, own.length - 1) * ADDRESS_GAP;
    const height = Math.max(SIZE.service.h, stack);
    const centre = y + height / 2;
    middle.set(s.id, centre);
    places.push({ id: `service-${s.id}`, kind: 'service', refId: s.id, x: COLUMN.service, y: centre - SIZE.service.h / 2 });
    own.forEach((d, i) => {
      places.push({ id: `address-${d.id}`, kind: 'address', refId: d.id, x: COLUMN.address, y: centre - stack / 2 + i * (SIZE.address.h + ADDRESS_GAP) });
      roads.push({ id: `road-address-${d.id}`, from: `address-${d.id}`, to: `service-${s.id}` });
    });
    y += height + ROW_GAP;
  }

  // A database stands level with the middle of the services that use it, pushed down only by the one above.
  const wanted = graph.databases.flatMap((d) => {
    const at = [...new Set(uses.filter((a) => a.databaseId === d.id).map((a) => a.serviceId))].map((id) => middle.get(id)!);
    return at.length > 0 ? [{ d, y: at.reduce((sum, v) => sum + v, 0) / at.length - SIZE.database.h / 2 }] : [];
  }).sort((a, b) => a.y - b.y);
  let below = 0;
  for (const { d, y: want } of wanted) {
    const at = Math.max(want, below);
    places.push({ id: `database-${d.id}`, kind: 'database', refId: d.id, x: COLUMN.database, y: at });
    below = at + SIZE.database.h + ROW_GAP;
  }
  for (const pair of new Set(uses.map((a) => `${a.serviceId}-${a.databaseId}`))) {
    const [service, database] = pair.split('-');
    roads.push({ id: `road-database-${pair}`, from: `service-${service}`, to: `database-${database}` });
  }

  const alone = [
    ...graph.services.filter((s) => !middle.has(s.id)).map((s) => ({ kind: 'service' as const, refId: s.id })),
    ...graph.databases.filter((d) => !wanted.some((w) => w.d.id === d.id)).map((d) => ({ kind: 'database' as const, refId: d.id })),
  ];
  const end = Math.max(y, below);
  if (alone.length === 0) return { places, roads, width: WIDTH, height: Math.max(0, end - ROW_GAP), aloneY: null };
  const aloneY = end > 0 ? end + ROW_GAP : 0;
  const step = (WIDTH - SIZE.service.w) / (ALONE_COLUMNS - 1);
  alone.forEach((item, i) => {
    places.push({ ...item, id: `${item.kind}-${item.refId}`, x: (i % ALONE_COLUMNS) * step, y: aloneY + 40 + Math.floor(i / ALONE_COLUMNS) * (SIZE.service.h + ROW_GAP) });
  });
  return { places, roads, width: WIDTH, height: aloneY + 40 + Math.ceil(alone.length / ALONE_COLUMNS) * (SIZE.service.h + ROW_GAP) - ROW_GAP, aloneY };
}

/** Everything a visitor or a query passes on its way through `id`: up the roads that lead here, down the ones that leave. */
export function pathThrough(id: string, roads: readonly Road[]): Set<string> {
  const path = new Set([id]);
  const walk = (at: string, near: 'from' | 'to', far: 'from' | 'to') => {
    for (const road of roads) {
      if (road[near] !== at || path.has(road.id)) continue;
      path.add(road.id);
      path.add(road[far]);
      walk(road[far], near, far);
    }
  };
  walk(id, 'from', 'to');
  walk(id, 'to', 'from');
  return path;
}

export interface Area { x: number; y: number; width: number; height: number }

/** The smallest area that holds these places. */
export function areaOf(places: readonly Place[]): Area {
  const x = Math.min(...places.map((p) => p.x));
  const y = Math.min(...places.map((p) => p.y));
  return {
    x, y,
    width: Math.max(...places.map((p) => p.x + SIZE[p.kind].w)) - x,
    height: Math.max(...places.map((p) => p.y + SIZE[p.kind].h)) - y,
  };
}

/**
 * The view that shows an area at a size a person can read: whole if it fits. If
 * not, the middle of what matters in it (`around`), or its top left without one.
 */
export function frame(area: Area, box: { width: number; height: number }, around?: Area): { x: number; y: number; zoom: number } {
  const margin = 32;
  /** The list of services lies over the top of the picture. */
  const top = 72;
  const zoom = Math.min(1.15, Math.max(0.72, Math.min((box.width - margin * 2) / area.width, (box.height - top - margin) / area.height)));
  const along = (start: number, length: number, room: number, before: number, after: number, middle: number | undefined) => {
    const free = room - before - after;
    if (length * zoom <= free) return before + (free - length * zoom) / 2 - start * zoom;
    return middle === undefined ? before - start * zoom : room / 2 - middle * zoom;
  };
  return {
    zoom,
    x: along(area.x, area.width, box.width, margin, margin, around && around.x + around.width / 2),
    y: along(area.y, area.height, box.height, top, margin, around && around.y + around.height / 2),
  };
}
