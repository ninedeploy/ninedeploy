import { useQuery } from '@tanstack/react-query';
import {
  Background, BackgroundVariant, BaseEdge, type Edge, type EdgeProps, getBezierPath, Handle, type Node, type NodeProps,
  Panel, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Viewport,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { ArrowUpRight, Database, Download, Globe, Maximize2, RefreshCw, Server, X, ZoomIn, ZoomOut } from 'lucide-react';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { TopologyGraph } from '@ninedeploy/sdk';
import { LAMP } from '../../components/RowList.js';
import { ActionMenu, SECOND_ACTION } from '../../components/PageActions.js';
import { cn, EmptyState, ErrorCard, PageHeader, Select, Skeleton, StatusBadge } from '../../components/ui.js';
import { api } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.js';
import { ENGINE_LABEL } from '../../lib/engines.js';
import { downloadBlob, formatBytes } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { useExperienceMode } from '../../lib/mode.js';
import { useThemeMode } from '../../lib/theme.js';
import { useMediaQuery } from '../../lib/useMediaQuery.js';
import { lamp } from '../../scene/lamp.js';
import { type Area, areaOf, frame, pathThrough, type PlaceKind, planTopology, SIZE, type TopologyPlan } from './map.js';

interface Thing {
  id: string;
  kind: PlaceKind;
  refId: number;
  name: string;
  /** null for an address: it has no state of its own. */
  status: string | null;
  cpuPct?: number | undefined;
  memMb?: number | undefined;
}

const ICON = { address: Globe, service: Server, database: Database } as const;

/** What is picked, and what lies on its way (null: nothing is picked, all of it is lit). */
const Picked = createContext<{ id: string | null; path: Set<string> | null; pick: (id: string | null) => void }>({ id: null, path: null, pick: () => {} });

function PlaceNode({ id, data }: NodeProps) {
  const { thing, detail } = data as unknown as { thing: Thing; detail: string };
  const { id: picked, path, pick } = useContext(Picked);
  const Icon = ICON[thing.kind];
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} className="!opacity-0" />
      <button
        type="button"
        aria-pressed={picked === id}
        aria-label={[thing.name, detail].filter(Boolean).join(', ')}
        onClick={() => pick(picked === id ? null : id)}
        className={cn(
          'pointer-events-auto flex h-full w-full cursor-pointer items-center gap-3 rounded-xl border bg-surface px-3.5 text-left transition-[opacity,border-color] duration-200 hover:border-accent',
          picked === id ? 'border-accent' : 'border-line',
          path && !path.has(id) && 'opacity-30',
        )}
      >
        <Icon size={thing.kind === 'address' ? 16 : 19} aria-hidden="true" className="shrink-0 text-dim" />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-semibold" title={thing.name}>{thing.name}</span>
          {detail && <span className="block truncate text-sm text-dim">{detail}</span>}
        </span>
        {thing.status && <span aria-hidden="true" className={cn('h-2.5 w-2.5 shrink-0 rounded-full', LAMP[lamp(thing.status)])} />}
      </button>
      <Handle type="source" position={Position.Right} isConnectable={false} className="!opacity-0" />
    </>
  );
}

function NoteNode({ data }: NodeProps) {
  const { path } = useContext(Picked);
  return <p className={cn('text-sm text-dim transition-opacity', path && 'opacity-30')}>{(data as { text: string }).text}</p>;
}

/** A road, with a light running along it while both of its ends run. */
function RoadEdge({ id, data, ...at }: EdgeProps) {
  const { path } = useContext(Picked);
  const still = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [line] = getBezierPath(at);
  const lit = path?.has(id) === true;
  return (
    <g className="transition-opacity duration-200" opacity={path && !lit ? 0.15 : 1}>
      <BaseEdge path={line} style={{ stroke: lit ? 'var(--nd-fill)' : 'var(--nd-yard-line)', strokeWidth: 2 }} />
      {(data as { moving?: boolean } | undefined)?.moving && !still && (
        <circle r={3} fill="var(--nd-fill)">
          <animateMotion dur="2.8s" repeatCount="indefinite" path={line} />
        </circle>
      )}
    </g>
  );
}

/** The panel's 20rem and its margin. */
const BESIDE_WIDTH = 344;

// Outside the component: React Flow mounts every node again when these change identity.
const nodeTypes = { place: PlaceNode, note: NoteNode };
const edgeTypes = { road: RoadEdge };

/** The compact layout's topology: who reaches what. A pick lights its whole way and says the rest beside it. */
export function TopologyMap() {
  const t = useT();
  const { user } = useAuth();
  const { isAdvanced } = useExperienceMode();
  const narrow = useMediaQuery('(max-width: 1023px)');
  const query = useQuery({ queryKey: ['topology'], queryFn: () => api.topology.get(), refetchInterval: 15_000 });
  const live = useQuery({ queryKey: ['live-stats-snapshot'], queryFn: () => api.stats.snapshot(), refetchInterval: 4000 });
  // r472: the volume inventory is operator-only.
  const volumes = useQuery({ queryKey: ['volumes'], queryFn: () => api.volumes.list(), enabled: user?.isOperator === true });
  const [chosen, setChosen] = useState<string | null>(null);

  const graph = query.data;
  const plan = useMemo(() => (graph ? planTopology(graph) : null), [graph]);
  const things = useMemo(() => {
    const map = new Map<string, Thing>();
    if (!graph) return map;
    const use = (kind: 'service' | 'database', refId: number) => {
      const c = live.data?.containers.find((x) => x.kind === kind && x.refId === refId);
      return { cpuPct: c?.cpuPct, memMb: c?.memMb };
    };
    for (const d of graph.domains) map.set(`address-${d.id}`, { id: `address-${d.id}`, kind: 'address', refId: d.id, name: d.hostname, status: null });
    for (const s of graph.services) map.set(`service-${s.id}`, { id: `service-${s.id}`, kind: 'service', refId: s.id, name: s.name, status: s.status, ...use('service', s.id) });
    for (const d of graph.databases) map.set(`database-${d.id}`, { id: `database-${d.id}`, kind: 'database', refId: d.id, name: d.name, status: d.status, ...use('database', d.id) });
    return map;
  }, [graph, live.data]);
  // What was picked may be gone from the next answer.
  const picked = chosen !== null && plan?.places.some((p) => p.id === chosen) ? chosen : null;
  const context = useMemo(() => ({ id: picked, path: picked && plan ? pathThrough(picked, plan.roads) : null, pick: setChosen }), [picked, plan]);
  const sizes = useMemo(() => new Map((volumes.data ?? []).map((v) => [v.name, v.sizeBytes])), [volumes.data]);

  const orphans = graph?.volumes.filter((v) => !v.owner).length ?? 0;
  return (
    <div className="nd-fade">
      <PageHeader
        title={t('Topology')}
        subtitle={t('How visitors reach your services, and which databases those use.')}
        actions={(
          <>
            {isAdvanced && <Link to="/networks" className={SECOND_ACTION}>{t('Docker networks')}</Link>}
            <ActionMenu
              label={t('Topology actions')}
              groups={[[
                { icon: RefreshCw, label: t('Refresh'), run: () => void query.refetch() },
                {
                  icon: Download,
                  label: t('Export as JSON'),
                  run: graph && (() => downloadBlob(JSON.stringify(graph, null, 2), `ninedeploy-topology-${new Date().toISOString().slice(0, 10)}.json`, 'application/json')),
                },
              ]]}
            />
          </>
        )}
      />
      {query.isError && !graph ? (
        <ErrorCard title={t('Couldn\'t load infrastructure topology')} error={query.error} onRetry={() => void query.refetch()} />
      ) : !graph || !plan ? (
        <Skeleton className="h-[60vh] w-full" />
      ) : (
        <div className="space-y-4">
          {!graph.gateway.running && graph.domains.length > 0 && (
            <p role="alert" className="text-bad">
              {t('The proxy is not running, so no address answers.')} <Link to="/traefik" className="underline">{t('Open the proxy page')}</Link>
            </p>
          )}
          {plan.places.length === 0 ? (
            <EmptyState icon={<Server size={24} />} title={t('Nothing to draw yet')} hint={t('Deploy a service or provision a database to see live routing and data links.')} />
          ) : narrow ? (
            <TopologyList graph={graph} />
          ) : (
            <Picked.Provider value={context}>
              <ReactFlowProvider>
                <Canvas plan={plan} things={things} running={graph.gateway.running} services={graph.services}>
                  {picked && <Beside thing={things.get(picked)!} graph={graph} sizes={sizes} />}
                </Canvas>
              </ReactFlowProvider>
            </Picked.Provider>
          )}
          {orphans > 0 && user?.isOperator === true && (
            <p className="text-sm text-dim">
              {orphans === 1 ? t('1 volume belongs to no service or database.') : t('{n} volumes belong to no service or database.', { n: orphans })}{' '}
              <Link to="/volumes" className="text-accent-ink hover:underline">{t('See the volumes')}</Link>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function Canvas({ plan, things, running, services, children }: { plan: TopologyPlan; things: Map<string, Thing>; running: boolean; services: TopologyGraph['services']; children: ReactNode }) {
  const t = useT();
  const colorMode = useThemeMode();
  const { id: picked, path, pick } = useContext(Picked);
  const still = useMediaQuery('(prefers-reduced-motion: reduce)');
  const box = useRef<HTMLDivElement>(null);
  const { getViewport, setViewport, zoomIn, zoomOut } = useReactFlow();
  const [ready, setReady] = useState(false);

  const nodes = useMemo<Node[]>(() => [
    ...plan.places.map((p): Node => {
      const { w, h } = SIZE[p.kind];
      const thing = things.get(p.id)!;
      const detail = [
        thing.status !== null && lamp(thing.status) === 'off' ? t('not running') : null,
        thing.memMb != null ? `${thing.memMb} MB` : null,
        thing.cpuPct != null ? `CPU ${thing.cpuPct.toFixed(1)}%` : null,
      ].filter(Boolean).join(', ');
      return {
        id: p.id, type: 'place', position: { x: p.x, y: p.y }, width: w, height: h, data: { thing, detail },
        // Said here, so an answer every few seconds never makes React Flow measure again and drop the roads meanwhile.
        handles: [{ type: 'target', position: Position.Left, x: 0, y: h / 2 }, { type: 'source', position: Position.Right, x: w, y: h / 2 }],
      };
    }),
    ...(plan.aloneY === null ? [] : [{ id: 'alone', type: 'note', position: { x: 0, y: plan.aloneY }, width: 600, height: 24, data: { text: t('No address and no link to anything else') } }]),
  ], [plan, things, t]);
  const edges = useMemo<Edge[]>(() => {
    const up = (id: string) => { const s = things.get(id)!.status; return s === null ? running : s === 'running'; };
    return plan.roads.map((r) => ({ id: r.id, type: 'road', source: r.from, target: r.to, data: { moving: up(r.from) && up(r.to) } }));
  }, [plan, things, running]);

  /** Shows an area in the middle of what the panel beside it leaves free. */
  const show = useCallback((area: Area, taken: number, duration: number, around?: Area) => {
    const size = box.current?.getBoundingClientRect();
    if (size) void setViewport(frame(area, { width: size.width - taken, height: size.height }, around), { duration });
  }, [setViewport]);
  const { width, height } = plan;
  const whole = useMemo(() => ({ x: 0, y: 0, width, height }), [width, height]);
  // Again only when the plan changes size: a person who moved the picture keeps it.
  useEffect(() => { if (ready) show(whole, 0, 0); }, [ready, show, whole]);

  // A pick brings its whole way into view; letting go of it returns to where the person was.
  const before = useRef<Viewport | null>(null);
  const latest = useRef({ plan, path, still });
  useLayoutEffect(() => { latest.current = { plan, path, still }; });
  useEffect(() => {
    const now = latest.current;
    const duration = now.still ? 0 : 450;
    if (picked && now.path) {
      before.current ??= getViewport();
      const way = now.plan.places.filter((p) => now.path!.has(p.id));
      show(areaOf(way), BESIDE_WIDTH, duration, areaOf(way.filter((p) => p.id === picked)));
    } else if (before.current) {
      void setViewport(before.current, { duration });
      before.current = null;
    }
  }, [picked, show, getViewport, setViewport]);

  const control = 'grid h-9 w-9 place-items-center text-dim transition-colors hover:text-ink';
  return (
    <div ref={box} className="relative h-[calc(100dvh-15rem)] min-h-96 overflow-hidden rounded-2xl border border-line">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onInit={() => setReady(true)}
        onPaneClick={() => pick(null)}
        colorMode={colorMode}
        proOptions={{ hideAttribution: true }}
        style={{ background: 'transparent' }}
        minZoom={0.3}
        maxZoom={1.6}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        elementsSelectable={false}
        // The wheel scrolls the page; Ctrl and the wheel, a pinch or the buttons zoom.
        zoomOnScroll={false}
        preventScrolling={false}
        deleteKeyCode={null}
      >
        <Background variant={BackgroundVariant.Dots} gap={24} size={1.2} color="var(--nd-line)" />
        <Panel position="top-left">
          <Select aria-label={t('Focus service')} value={picked?.startsWith('service-') ? picked : ''} onChange={(e) => pick(e.target.value || null)} className="w-52">
            <option value="">{t('Find a service')}</option>
            {services.map((s) => <option key={s.id} value={`service-${s.id}`}>{s.name}</option>)}
          </Select>
        </Panel>
        <Panel position="bottom-left">
          <div className="flex rounded-xl border border-line bg-surface">
            <button type="button" onClick={() => void zoomOut({ duration: 200 })} title={t('Zoom out')} aria-label={t('Zoom out')} className={control}><ZoomOut size={17} /></button>
            <button type="button" onClick={() => void zoomIn({ duration: 200 })} title={t('Zoom in')} aria-label={t('Zoom in')} className={control}><ZoomIn size={17} /></button>
            <button type="button" onClick={() => { pick(null); before.current = null; show(whole, 0, still ? 0 : 400); }} title={t('Fit to view')} aria-label={t('Fit to view')} className={control}><Maximize2 size={16} /></button>
          </div>
        </Panel>
      </ReactFlow>
      {children}
    </div>
  );
}

/** What is known of the pick, beside the picture. The names in it can be picked in turn. */
function Beside({ thing, graph, sizes }: { thing: Thing; graph: TopologyGraph; sizes: Map<string, number> }) {
  const t = useT();
  const { pick } = useContext(Picked);
  const isService = thing.kind === 'service';
  const service = isService ? graph.services.find((s) => s.id === thing.refId) : undefined;
  const database = thing.kind === 'database' ? graph.databases.find((d) => d.id === thing.refId) : undefined;
  const domain = thing.kind === 'address' ? graph.domains.find((d) => d.id === thing.refId) : undefined;
  const go = (id: string, name: string) => (
    <button key={id} type="button" onClick={() => pick(id)} className="block max-w-full truncate text-left text-accent-ink hover:underline">{name}</button>
  );
  const owned = graph.volumes.filter((v) => v.owner?.kind === thing.kind && v.owner.refId === thing.refId);
  const networks = service ? graph.networks.filter((n) => n.containers.some((c) => c === service.runtimeId || c === `nd-svc-${service.slug}`)) : [];
  const rows: Array<[string, ReactNode]> = [];
  const add = (name: string, items: ReactNode[]) => { if (items.length > 0) rows.push([name, items]); };
  if (service) {
    if (service.port) add(t('Port'), [service.port]);
    add(t('Addresses'), graph.domains.filter((d) => d.serviceId === service.id).map((d) => go(`address-${d.id}`, d.hostname)));
    add(t('Databases'), [...new Set(graph.attachments.filter((a) => a.serviceId === service.id).map((a) => a.databaseId))]
      .flatMap((id) => graph.databases.filter((d) => d.id === id)).map((d) => go(`database-${d.id}`, d.name)));
  }
  if (database) {
    add(t('Engine'), [ENGINE_LABEL[database.engine] ?? database.engine]);
    add(t('Used by'), [...new Set(graph.attachments.filter((a) => a.databaseId === database.id).map((a) => a.serviceId))]
      .flatMap((id) => graph.services.filter((s) => s.id === id)).map((s) => go(`service-${s.id}`, s.name)));
  }
  if (domain) {
    add(t('Service'), graph.services.filter((s) => s.id === domain.serviceId).map((s) => go(`service-${s.id}`, s.name)));
    add(t('Certificate'), [domain.ssl ? 'HTTPS' : t('none, plain HTTP')]);
  }
  if (thing.cpuPct != null) add('CPU', [`${thing.cpuPct.toFixed(1)}%`]);
  if (thing.memMb != null) add(t('Memory'), [`${thing.memMb} MB`]);
  add(t('Volumes'), owned.map((v) => <span key={v.name} className="block truncate" title={v.name}>{v.name}{sizes.has(v.name) ? ` (${formatBytes(sizes.get(v.name)!)})` : ''}</span>));
  add(t('Networks'), networks.map((n) => <span key={n.name} className="block truncate" title={n.name}>{n.name}</span>));

  const open = 'inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 font-semibold text-on-accent transition hover:brightness-110';
  return (
    <section aria-label={thing.name} className="nd-fade absolute right-4 top-4 z-20 max-h-[calc(100%-2rem)] w-80 overflow-y-auto rounded-2xl border border-line bg-surface p-5 shadow-2xl shadow-black/30">
      <div className="flex items-start justify-between gap-3">
        <h2 className="min-w-0 break-words font-display text-xl font-semibold">{thing.name}</h2>
        <button type="button" onClick={() => pick(null)} aria-label={t('Close')} className="-mr-1 -mt-1 grid h-8 w-8 shrink-0 place-items-center rounded-lg text-dim hover:bg-raised hover:text-ink"><X size={17} /></button>
      </div>
      {thing.status && <div className="mt-2"><StatusBadge status={thing.status} /></div>}
      <dl className="mt-4 text-sm">
        {rows.map(([name, value]) => (
          <div key={name} className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 border-t border-line py-2">
            <dt className="text-dim">{name}</dt>
            <dd className="min-w-0 space-y-1">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-4">
        {service && <Link to={`/services/${service.id}`} className={open}>{t('Open the service')}</Link>}
        {database && <Link to={`/databases/${database.id}`} className={open}>{t('Open the database')}</Link>}
        {domain && !domain.hostname.startsWith('*.') && (
          <a href={`${domain.ssl ? 'https' : 'http'}://${domain.hostname}`} target="_blank" rel="noreferrer" className={open}>{t('Visit it')} <ArrowUpRight size={16} /></a>
        )}
      </div>
    </section>
  );
}

/** On a phone or a tablet the same picture is a list: a drawing three columns wide would be too small to read. */
function TopologyList({ graph }: { graph: TopologyGraph }) {
  const loose = graph.databases.filter((d) => !graph.attachments.some((a) => a.databaseId === d.id));
  return (
    <ul className="divide-y divide-line border-y border-line">
      {graph.services.map((s) => {
        const used = new Set(graph.attachments.filter((a) => a.serviceId === s.id).map((a) => a.databaseId));
        return (
          <li key={s.id} className="space-y-1.5 py-4">
            <div className="flex items-center justify-between gap-3">
              <Link to={`/services/${s.id}`} className="min-w-0 truncate text-lg font-semibold">{s.name}</Link>
              <StatusBadge status={s.status} />
            </div>
            {graph.domains.filter((d) => d.serviceId === s.id).map((d) => (
              <p key={d.id} className="flex items-center gap-2 text-sm text-dim"><Globe size={15} aria-hidden="true" className="shrink-0" /><span className="truncate">{d.hostname}</span></p>
            ))}
            {graph.databases.filter((d) => used.has(d.id)).map((d) => (
              <Link key={d.id} to={`/databases/${d.id}`} className="flex items-center gap-2 text-sm text-accent-ink"><Database size={15} aria-hidden="true" className="shrink-0" /><span className="truncate">{d.name}</span></Link>
            ))}
          </li>
        );
      })}
      {loose.map((d) => (
        <li key={`db-${d.id}`} className="flex items-center justify-between gap-3 py-4">
          <Link to={`/databases/${d.id}`} className="flex min-w-0 items-center gap-2 text-lg font-semibold"><Database size={17} aria-hidden="true" className="shrink-0 text-dim" /><span className="truncate">{d.name}</span></Link>
          <StatusBadge status={d.status} />
        </li>
      ))}
    </ul>
  );
}
