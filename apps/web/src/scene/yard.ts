import { drawsInSoftware, watchPace } from './pace.js';
import {
  ACESFilmicToneMapping, BoxGeometry, type BufferGeometry, Color, CylinderGeometry, DirectionalLight, Group, HemisphereLight, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, OrthographicCamera, PointLight, Quaternion, Scene, SphereGeometry, Vector3, WebGLRenderer,
} from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { pathOf, planYard, pointOn, type YardLink, type YardNode, type YardSpot, type YardState } from './yardLayout.js';

/** The colours the scene takes from the theme (see YardScene.tsx). */
export interface YardColors { ground: string; line: string; live: string; busy: string; bad: string; asleep: string; off: string; database: string; light: boolean }

export interface YardOptions {
  canvas: HTMLCanvasElement;
  colors: YardColors;
  /** No movement of its own: the scene is drawn when something changes. */
  still: boolean;
  /** Screen positions of every node's top, after each drawn frame that moved them. */
  onPlace: (places: Map<string, { x: number; y: number }>) => void;
}

const BOX = { w: 2.7, h: 1.05, d: 1.15 };
const CRANE_HEIGHT = 5;
const FRAME_MS = 1000 / 30;
/** The panel stays open all day: without a visitor's hand on it the scene rests. */
const REST_AFTER_MS = 90_000;

/** A shipping container: a body, corrugated long sides, a frame at each end. */
function containerGeometry(): BufferGeometry {
  const parts: BufferGeometry[] = [new BoxGeometry(BOX.w, BOX.h, BOX.d)];
  const ribs = 11;
  for (const side of [-1, 1]) {
    for (let i = 0; i < ribs; i++) {
      parts.push(new BoxGeometry(0.1, BOX.h * 0.8, 0.05).translate(-BOX.w / 2 + 0.28 + (i * (BOX.w - 0.56)) / (ribs - 1), 0, side * (BOX.d / 2 + 0.02)));
    }
    for (const end of [-1, 1]) {
      parts.push(new BoxGeometry(0.12, BOX.h + 0.03, 0.12).translate(end * (BOX.w / 2 - 0.05), 0, side * (BOX.d / 2 - 0.02)));
    }
  }
  const merged = mergeGeometries(parts);
  for (const part of parts) part.dispose();
  return merged;
}

/** A storage tank: a drum with a rim at each of its rings. */
function tankGeometry(): BufferGeometry {
  const parts: BufferGeometry[] = [new CylinderGeometry(0.88, 0.88, 1.5, 36)];
  for (const y of [-0.72, -0.24, 0.24, 0.72]) parts.push(new CylinderGeometry(0.94, 0.94, 0.09, 36).translate(0, y, 0));
  const merged = mergeGeometries(parts);
  for (const part of parts) part.dispose();
  return merged;
}

export interface Yard {
  update(nodes: readonly YardNode[], links: readonly YardLink[]): void;
  setColors(colors: YardColors): void;
  resize(): void;
  /** The pointer over the scene, -1 to 1 on each axis; null when it left. */
  point(at: { x: number; y: number } | null): void;
  /** Mark one node (hovered or focused in the page). */
  mark(key: string | null): void;
  dispose(): void;
}

/** Throws where WebGL is not available. */
export function createYard({ canvas, colors: initial, still, onPlace }: YardOptions): Yard {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
  const gl = renderer.getContext();
  const named = gl.getExtension('WEBGL_debug_renderer_info');
  const software = drawsInSoftware(String(gl.getParameter(named ? named.UNMASKED_RENDERER_WEBGL : gl.RENDERER)));
  // Calm: nothing moves by itself, and a picture is drawn only when it changed.
  // By the person's choice, without a graphics card, or once frames come late:
  // the animation then took the time the page's own clicks need.
  let calm = still || software;
  const fallsBehind = watchPace();
  renderer.setPixelRatio(software ? 1 : Math.min(2, window.devicePixelRatio || 1));
  renderer.shadowMap.enabled = true;
  // Reading the compiler's log makes the whole page wait for the compiler.
  renderer.debug.checkShaderErrors = import.meta.env.DEV;
  renderer.toneMapping = ACESFilmicToneMapping;

  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 200);
  const sky = new HemisphereLight(0xffffff, 0x8090b0, 1);
  const sun = new DirectionalLight(0xffffff, 2.6);
  sun.position.set(-11, 15, 7);
  sun.castShadow = true;
  sun.shadow.mapSize.setScalar(software ? 512 : 2048);
  sun.shadow.bias = -0.0008;
  sun.shadow.normalBias = 0.03;
  scene.add(sky, sun, sun.target);

  const concrete = new MeshStandardMaterial({ roughness: 0.95, metalness: 0 });

  const boxGeometry = containerGeometry();
  const drumGeometry = tankGeometry();
  const lampGeometry = new SphereGeometry(0.11, 12, 8);
  const packetGeometry = new BoxGeometry(0.42, 0.1, 0.14);
  const slabGeometry = new BoxGeometry(1, 0.04, 1);
  const cableGeometry = new BoxGeometry(0.03, 1, 0.03);
  const steel = new MeshStandardMaterial({ roughness: 0.48, metalness: 0.35 });
  const glow = new MeshBasicMaterial({ toneMapped: false });
  const paint = new MeshBasicMaterial({ toneMapped: false });
  const gateSteel = new MeshStandardMaterial({ roughness: 0.5, metalness: 0.2 });
  const beacon = new MeshBasicMaterial({ color: '#ffe2b0', toneMapped: false });

  let colors = initial;
  let built = new Group();
  scene.add(built);
  let nodes: readonly YardNode[] = [];
  let links: readonly YardLink[] = [];
  let shape = '';
  let looks = '';
  let boxes: InstancedMesh | null = null;
  let drums: InstancedMesh | null = null;
  let lamps: InstancedMesh | null = null;
  let pads: InstancedMesh | null = null;
  let packets: InstancedMesh | null = null;
  let cables: InstancedMesh | null = null;
  let spots = new Map<string, YardSpot>();
  let routes: { path: YardSpot[]; length: number }[] = [];
  let bounds = { halfX: 6, halfZ: 5 };
  /** How tall the tallest thing on the quay is. */
  let headroom = 3;
  let marked: string | null = null;
  /** The height the crane holds each lifted container at, eased towards its target. */
  const lifts = new Map<string, number>();

  const matrix = new Matrix4();
  const none = new Quaternion();
  const quarter = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2);
  const at = new Vector3();
  const size = new Vector3(1, 1, 1);
  const tint = new Color();
  const white = new Color('#ffffff');
  const put = (mesh: InstancedMesh, i: number, x: number, y: number, z: number, turn = none, sx = 1, sy = 1, sz = 1) => {
    mesh.setMatrixAt(i, matrix.compose(at.set(x, y, z), turn, size.set(sx, sy, sz)));
  };

  const colorOf = (state: YardState, kind: YardNode['kind']) => (state === 'live' && kind === 'database' ? colors.database : colors[state]);
  const topOf = (node: YardNode) => (node.kind === 'database' ? 1.62 : node.levels * (BOX.h + 0.04));
  const make = (geometry: BufferGeometry, material: MeshStandardMaterial | MeshBasicMaterial, count: number, shadow: boolean) => {
    const mesh = new InstancedMesh(geometry, material, Math.max(1, count));
    mesh.count = count;
    mesh.castShadow = shadow;
    mesh.receiveShadow = shadow;
    mesh.frustumCulled = false;
    built.add(mesh);
    return mesh;
  };

  /** Everything that only changes when the yard's shape does. */
  const build = () => {
    scene.remove(built);
    for (const child of built.children) if (child instanceof InstancedMesh) child.dispose();
    built = new Group();
    scene.add(built);
    const plan = planYard(nodes);
    spots = plan.spots;
    const known = (key: string) => (key === 'gate' ? plan.gate : spots.get(key));
    routes = links.flatMap((link) => {
      const from = known(link.from);
      const to = known(link.to);
      if (!from || !to) return [];
      const path = pathOf(from, to);
      return [{ path, length: path.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - path[i]!.x, p.z - path[i]!.z), 0) }];
    });
    const xs = [...spots.values(), plan.gate].map((s) => Math.abs(s.x));
    const zs = [...spots.values(), plan.gate].map((s) => Math.abs(s.z));
    bounds = { halfX: Math.max(5.2, Math.max(...xs) + BOX.w * 0.5 + 1.1), halfZ: Math.max(...zs) + 1.2 };

    // The quay everything stands on, with a light mast at two opposite corners.
    const quay = new Mesh(new RoundedBoxGeometry(bounds.halfX * 2, 0.5, bounds.halfZ * 2, 3, 0.18), concrete);
    quay.position.y = -0.25;
    quay.receiveShadow = true;
    built.add(quay);
    for (const side of [-1, 1]) {
      const mast = new Mesh(new CylinderGeometry(0.05, 0.08, 3.6, 8), gateSteel);
      mast.position.set(side * (bounds.halfX - 0.35), 1.8, -side * (bounds.halfZ - 0.35));
      const head = new Mesh(new BoxGeometry(0.5, 0.1, 0.24), beacon);
      head.position.set(side * (bounds.halfX - 0.5), 3.6, -side * (bounds.halfZ - 0.45));
      const light = new PointLight('#ffd9a0', colors.light ? 0 : 26, 14, 1.8);
      light.position.set(side * (bounds.halfX - 1), 3.3, -side * (bounds.halfZ - 1));
      built.add(mast, head, light);
    }

    boxes = make(boxGeometry, steel, nodes.reduce((sum, n) => sum + (n.kind === 'service' ? n.levels : 0), 0), true);
    drums = make(drumGeometry, steel, nodes.filter((n) => n.kind === 'database').length, true);
    lamps = make(lampGeometry, glow, nodes.length, false);
    pads = make(slabGeometry, paint, nodes.length * 4 + routes.reduce((sum, r) => sum + r.path.length - 1, 0), false);
    packets = make(packetGeometry, glow, routes.length * 2, false);
    cables = make(cableGeometry, paint, nodes.length * 4, false);

    // Painted bays and lanes: thin lines on the ground.
    let p = 0;
    for (const node of nodes) {
      const s = spots.get(node.key)!;
      const w = node.kind === 'database' ? 2.5 : BOX.w + 0.7;
      const d = node.kind === 'database' ? 2.3 : BOX.d + 0.8;
      for (const side of [-1, 1]) {
        put(pads, p++, s.x, 0.01, s.z + (side * d) / 2, none, w, 0.3, 0.045);
        put(pads, p++, s.x + (side * w) / 2, 0.01, s.z, none, 0.045, 0.3, d);
      }
    }
    for (const route of routes) {
      for (let i = 1; i < route.path.length; i++) {
        const a = route.path[i - 1]!;
        const b = route.path[i]!;
        put(pads, p++, (a.x + b.x) / 2, 0.006, (a.z + b.z) / 2, none, Math.abs(b.x - a.x) + 0.07, 0.3, Math.abs(b.z - a.z) + 0.07);
      }
    }
    pads.instanceMatrix.needsUpdate = true;

    // The gate visitors come in through.
    if (links.some((link) => link.from === 'gate')) {
      for (const side of [-1, 1]) {
        const post = new Mesh(new BoxGeometry(0.24, 1.9, 0.24), gateSteel);
        post.position.set(plan.gate.x + side * 1.15, 0.95, plan.gate.z);
        post.castShadow = true;
        built.add(post);
      }
      const beam = new Mesh(new BoxGeometry(2.54, 0.24, 0.24), gateSteel);
      beam.position.set(plan.gate.x, 1.95, plan.gate.z);
      beam.castShadow = true;
      built.add(beam);
      const light = new Mesh(new BoxGeometry(1.9, 0.06, 0.06), beacon);
      light.position.set(plan.gate.x, 1.8, plan.gate.z + 0.1);
      built.add(light);
    }
    headroom = Math.max(1.9, ...nodes.map((n) => topOf(n) + (n.lift === undefined ? 0 : CRANE_HEIGHT * 0.7)));
    recolor();
    frameCamera();
  };

  const recolor = () => {
    if (!boxes || !drums || !lamps || !pads || !packets || !cables) return;
    let b = 0;
    let d = 0;
    nodes.forEach((node, i) => {
      const base = tint.set(colorOf(node.state, node.kind));
      // No two containers left the paint shop alike.
      base.multiplyScalar(0.9 + ((node.key.length * 7 + i * 5) % 9) / 45);
      if (node.key === marked) base.lerp(white, 0.35);
      if (node.kind === 'database') drums!.setColorAt(d++, base);
      else for (let level = 0; level < node.levels; level++) boxes!.setColorAt(b++, base);
      lamps!.setColorAt(i, tint.set(colorOf(node.state, node.kind)).lerp(white, 0.45));
    });
    for (let i = 0; i < pads.count; i++) pads.setColorAt(i, tint.set(colors.line));
    for (let i = 0; i < packets.count; i++) packets.setColorAt(i, tint.set(colors.live).lerp(white, 0.4));
    for (let i = 0; i < cables.count; i++) cables.setColorAt(i, tint.set(colors.busy));
    for (const mesh of [boxes, drums, lamps, pads, packets, cables]) if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    gateSteel.color.set(colors.off);
    concrete.color.set(colors.ground);
    sky.intensity = colors.light ? 2.6 : 1.5;
    sun.intensity = colors.light ? 2.6 : 2.3;
    sun.color.set(colors.light ? '#fff6e8' : '#cfe0ff');
  };

  /** Places what moves. Returns whether anything is still under way. */
  const pose = (now: number): boolean => {
    if (!boxes || !drums || !lamps || !packets || !cables) return false;
    let moving = false;
    let b = 0;
    let d = 0;
    let c = 0;
    nodes.forEach((node, i) => {
      const s = spots.get(node.key)!;
      // A deploy the page knows no progress of: the crane works in a slow loop.
      const goal = node.lift ?? (node.state === 'busy' ? (calm ? 0.35 : 0.3 + 0.22 * Math.sin(now / 900 + i)) : 0);
      const held = lifts.get(node.key) ?? goal;
      const next = calm || Math.abs(goal - held) < 0.002 ? goal : held + (goal - held) * 0.12;
      if (next !== goal) moving = true;
      lifts.set(node.key, next);
      const lift = next * CRANE_HEIGHT;
      if (node.kind === 'database') {
        put(drums!, d++, s.x, 0.78 + lift, s.z);
      } else {
        for (let level = 0; level < node.levels; level++) {
          const top = level === node.levels - 1;
          put(boxes!, b++, s.x, BOX.h / 2 + 0.02 + level * (BOX.h + 0.04) + (top ? lift : 0), s.z);
        }
      }
      const top = topOf(node) + lift;
      const beat = node.state === 'bad' && !calm ? 1.35 + 0.55 * Math.sin(now / 260) : 1;
      put(lamps!, i, s.x + (node.kind === 'database' ? 0 : BOX.w / 2 - 0.25), top + 0.1, s.z + (node.kind === 'database' ? 0 : BOX.d / 2 - 0.2), none, beat, beat, beat);
      for (const [cx, cz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) {
        // Among other stacks the crane is only hinted at; a launch shows it to the top.
        const length = lift <= 0.04 ? 0.0001 : node.lift === undefined ? 1.1 : 14;
        put(cables!, c++, s.x + cx * 1.1, top + length / 2, s.z + cz * 0.4, none, 1, length, 1);
      }
    });
    routes.forEach((route, r) => {
      for (let k = 0; k < 2; k++) {
        const t = calm ? 0.35 + k * 0.4 : ((now / 1000) * (2.1 / route.length) + k / 2 + r * 0.37) % 1;
        const spot = pointOn(route.path, t);
        put(packets!, r * 2 + k, spot.x, 0.09, spot.z, spot.alongX ? none : quarter);
      }
    });
    for (const mesh of [boxes, drums, lamps, packets, cables]) mesh.instanceMatrix.needsUpdate = true;
    return moving;
  };

  // ── Camera: a drawing-board view that leans a little towards the pointer.
  let lean = { x: 0, y: 0 };
  let leanGoal = { x: 0, y: 0 };
  const frameCamera = () => {
    const width = canvas.clientWidth || 1;
    const height = canvas.clientHeight || 1;
    const turn = Math.PI / 6 + lean.x * 0.08;
    const tilt = 0.6 + lean.y * 0.05;
    camera.position.set(Math.sin(turn) * 40, Math.tan(tilt) * 40, Math.cos(turn) * 40);
    camera.lookAt(0, 0.6, 0);
    camera.updateMatrixWorld();
    // Fit the quay's own outline, with room above it for the names.
    let left = Infinity;
    let right = -Infinity;
    let bottom = Infinity;
    let top = -Infinity;
    for (const x of [-1, 1]) for (const z of [-1, 1]) for (const y of [-0.5, headroom]) {
      at.set(x * bounds.halfX, y, z * bounds.halfZ).applyMatrix4(camera.matrixWorldInverse);
      left = Math.min(left, at.x); right = Math.max(right, at.x); bottom = Math.min(bottom, at.y); top = Math.max(top, at.y);
    }
    const aspect = width / height;
    const half = Math.max((top - bottom) / 2, (right - left) / 2 / aspect, 3.4) * 1.03;
    const cx = (left + right) / 2;
    const cy = (top + bottom) / 2;
    camera.left = cx - half * aspect;
    camera.right = cx + half * aspect;
    camera.top = cy + half;
    camera.bottom = cy - half;
    camera.updateProjectionMatrix();
    const reach = Math.max(bounds.halfX, bounds.halfZ) + 6;
    Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 1, far: 60 });
    sun.shadow.camera.updateProjectionMatrix();
  };
  const place = () => {
    const places = new Map<string, { x: number; y: number }>();
    for (const node of nodes) {
      const s = spots.get(node.key)!;
      at.set(s.x, topOf(node) + (lifts.get(node.key) ?? 0) * CRANE_HEIGHT + 0.45, s.z).project(camera);
      places.set(node.key, { x: ((at.x + 1) / 2) * canvas.clientWidth, y: ((1 - at.y) / 2) * canvas.clientHeight });
    }
    onPlace(places);
  };

  // ── The loop: 30 frames a second while someone is looking, none otherwise.
  let frame = 0;
  let last = 0;
  let awakeUntil = performance.now() + REST_AFTER_MS;
  let onScreen = true;
  let gone = false;
  let prepared = false;
  let preparing = 0;
  const draw = (now: number) => {
    const settled = !pose(now);
    lean = calm ? leanGoal : { x: lean.x + (leanGoal.x - lean.x) * 0.08, y: lean.y + (leanGoal.y - lean.y) * 0.08 };
    frameCamera();
    renderer.render(scene, camera);
    place();
    return settled;
  };
  let ticked = 0;
  const tick = (now: number) => {
    frame = 0;
    if (gone || document.hidden || !onScreen) { ticked = 0; return; }
    if (calm) { draw(0); return; }
    if (ticked && fallsBehind(now - ticked)) {
      calm = true;
      leanGoal = { x: 0, y: 0 };
      draw(0);
      return;
    }
    ticked = now;
    if (now - last >= FRAME_MS - 2) {
      last = now;
      draw(now);
    }
    if (now < awakeUntil) frame = requestAnimationFrame(tick);
    else ticked = 0;
  };
  const wake = () => {
    if (gone || !prepared) return;
    awakeUntil = performance.now() + REST_AFTER_MS;
    if (!frame) frame = requestAnimationFrame(tick);
  };
  /**
   * Has the materials compiled beside the page, then draws. A draw that comes
   * first would hold every click until the compiler is done: on a busy computer
   * without a graphics card that can be long.
   */
  const prepare = () => {
    const turn = ++preparing;
    prepared = false;
    void renderer.compileAsync(scene, camera).then(() => {
      if (gone || turn !== preparing) return;
      prepared = true;
      wake();
    });
  };
  const onVisible = () => { if (!document.hidden) wake(); };
  document.addEventListener('visibilitychange', onVisible);
  // Only to keep an animation going: a calm picture has nothing new to show.
  const onPointer = () => { if (!calm) wake(); };
  window.addEventListener('pointermove', onPointer, { passive: true });
  const watcher = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(([entry]) => {
    onScreen = entry?.isIntersecting ?? true;
    if (onScreen) wake();
  });
  watcher?.observe(canvas);

  const resize = () => {
    renderer.setSize(canvas.clientWidth || 1, canvas.clientHeight || 1, false);
    wake();
  };
  resize();

  return {
    update(nextNodes, nextLinks) {
      nodes = nextNodes;
      links = nextLinks;
      const nextShape = JSON.stringify([nodes.map((n) => [n.key, n.kind, n.levels]), links]);
      if (nextShape !== shape) {
        shape = nextShape;
        build();
        prepare();
      }
      for (const key of lifts.keys()) if (!nodes.some((n) => n.key === key)) lifts.delete(key);
      // The page hands over fresh numbers every few seconds. Only a difference one can see ends the rest.
      const nextLooks = JSON.stringify([shape, nodes.map((n) => [n.state, n.lift])]);
      if (nextLooks === looks) return;
      looks = nextLooks;
      recolor();
      wake();
    },
    setColors(next) {
      colors = next;
      recolor();
      wake();
    },
    resize,
    point(where) {
      if (calm) return;
      leanGoal = where ?? { x: 0, y: 0 };
      wake();
    },
    mark(key) {
      if (marked === key) return;
      marked = key;
      recolor();
      wake();
    },
    dispose() {
      gone = true;
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pointermove', onPointer);
      watcher?.disconnect();
      for (const item of [boxGeometry, drumGeometry, lampGeometry, packetGeometry, slabGeometry, cableGeometry, steel, glow, paint, gateSteel, beacon, concrete]) item.dispose();
      for (const child of built.children) if (child instanceof InstancedMesh) child.dispose(); else if (child instanceof Mesh) child.geometry.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
