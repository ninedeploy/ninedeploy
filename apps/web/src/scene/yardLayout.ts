/**
 * The yard: the server drawn as a container yard. This file is the plan of
 * it (what stands where, and the way traffic takes); `yard.ts` draws it.
 */
export type YardState = 'live' | 'busy' | 'bad' | 'asleep' | 'off';

export interface YardNode {
  key: string;
  kind: 'service' | 'database';
  state: YardState;
  /** Containers in the stack, 1 to 4. Grows with the memory in use. */
  levels: number;
  /** How far the crane still holds the top container up: 1 in the air, 0 down. */
  lift?: number;
}

export interface YardLink {
  /** A node's key, or `gate`: where visitors come in. */
  from: string;
  to: string;
}

export interface YardSpot { x: number; z: number }

export const CELL_X = 4.2;
export const CELL_Z = 3;

/** Memory in MiB to a stack's height: a new container each time it grows fourfold. */
export function levelsFor(memMb: number | null | undefined): number {
  if (!memMb || memMb < 64) return 1;
  return Math.min(4, 2 + Math.floor(Math.log2(memMb / 64) / 2));
}

/**
 * Where everything stands. The gate is at the front; services fill rows
 * behind it and databases take the rows after them, so a link always runs
 * away from the gate. Rows are filled from the middle outwards.
 */
export function planYard(nodes: readonly YardNode[]): { spots: Map<string, YardSpot>; gate: YardSpot; columns: number; rows: number } {
  const services = nodes.filter((n) => n.kind === 'service');
  const databases = nodes.filter((n) => n.kind === 'database');
  const columns = Math.max(3, Math.min(9, Math.ceil(Math.sqrt(nodes.length * 2.6))));
  const spots = new Map<string, YardSpot>();
  let row = 0;
  for (const group of [services, databases]) {
    for (let at = 0; at < group.length; at += columns) {
      const line = group.slice(at, at + columns);
      line.forEach((node, i) => {
        const offset = Math.ceil(i / 2) * (i % 2 === 0 ? -1 : 1);
        const shift = line.length % 2 === 0 ? -0.5 : 0;
        spots.set(node.key, { x: (offset + shift) * CELL_X, z: -row * CELL_Z });
      });
      row++;
    }
  }
  const rows = Math.max(1, row);
  const middle = ((rows - 1) * CELL_Z) / 2;
  for (const spot of spots.values()) spot.z += middle;
  return { spots, gate: { x: 0, z: middle + CELL_Z * 1.15 }, columns, rows };
}

/** The corners of a link: along the aisle in front of the target's row, then in. */
export function pathOf(from: YardSpot, to: YardSpot): YardSpot[] {
  const aisle = to.z + CELL_Z / 2;
  if (from.x === to.x) return [from, to];
  return [from, { x: from.x, z: aisle }, { x: to.x, z: aisle }, to];
}

/** The point `t` (0 to 1) of the way along a path. */
export function pointOn(path: readonly YardSpot[], t: number): YardSpot & { alongX: boolean } {
  const legs = path.slice(1).map((p, i) => Math.hypot(p.x - path[i]!.x, p.z - path[i]!.z));
  let left = Math.min(1, Math.max(0, t)) * legs.reduce((sum, leg) => sum + leg, 0);
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i]!;
    const a = path[i]!;
    const b = path[i + 1]!;
    if (left <= leg || i === legs.length - 1) {
      const k = leg === 0 ? 0 : Math.min(1, left / leg);
      return { x: a.x + (b.x - a.x) * k, z: a.z + (b.z - a.z) * k, alongX: Math.abs(b.x - a.x) > Math.abs(b.z - a.z) };
    }
    left -= leg;
  }
  return { ...path[0]!, alongX: false };
}

/** Room a name takes from top to top, with a hair of space. */
const NAME_ROW = 26;

/** Heights at which no name covers another: the one in front stays, the one behind moves up. */
export function spreadNames(names: readonly { key: string; x: number; y: number; width: number }[]): Map<string, number> {
  const settled: { x: number; y: number; width: number }[] = [];
  const heights = new Map<string, number>();
  for (const name of [...names].sort((a, b) => b.y - a.y)) {
    let y = name.y;
    // Settled names go from the front to the back, but one that moved up can pass the next.
    for (const other of [...settled].sort((a, b) => b.y - a.y)) {
      if (Math.abs(other.x - name.x) < (other.width + name.width) / 2 + 4 && Math.abs(other.y - y) < NAME_ROW) y = other.y - NAME_ROW;
    }
    settled.push({ x: name.x, y, width: name.width });
    heights.set(name.key, y);
  }
  return heights;
}
