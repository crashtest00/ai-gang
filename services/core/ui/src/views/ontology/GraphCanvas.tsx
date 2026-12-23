// The drawing (Ontology View REQ-04): nodes typed by class, edges labelled by property, and each statement drawn in
// its category's style, so a derived fact, an open assertion and a promoted fact look different. Every node and edge
// is a button that opens its panel (REQ-05).
import type { KeyboardEvent } from 'react';
import type { Profile } from '../../platform/semantics';
import { CATEGORY_NAMES, type Category, type Graph, type GraphEdge, type GraphNode } from './graph';
import type { Point } from './layout';
import { compact, primaryTypes, termLabel } from './vocabulary';

export type Selection = { kind: 'node'; iri: string } | { kind: 'edge'; key: string } | null;

/** Each category's line: its colour, its dashes and its weight. */
export const CATEGORY_STYLE: Record<Category, { stroke: string; dash?: string; width: number }> = {
  derived: { stroke: 'var(--muted-foreground)', width: 1.5 },
  open: { stroke: 'var(--caution)', dash: '6 4', width: 2.5 },
  promoted: { stroke: 'var(--primary)', width: 3.5 },
  other: { stroke: 'var(--border)', dash: '2 3', width: 1.5 },
};

const RADIUS = 18;
const PAD = 90;

export function nodeName(node: GraphNode | undefined, iri: string): string {
  return node?.label ?? compact(iri);
}

function short(text: string, max = 28): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function Swatch({ category }: { category: Category }) {
  const s = CATEGORY_STYLE[category];
  return (
    <svg width="36" height="10" aria-hidden="true">
      <line x1="2" y1="5" x2="34" y2="5" stroke={s.stroke} strokeWidth={s.width} strokeDasharray={s.dash} />
    </svg>
  );
}

/** The legend names the three categories a statement is drawn in. */
export function Legend() {
  return (
    <ul aria-label="Legend" className="m-0 flex list-none flex-wrap gap-4 p-0 text-[12px]">
      {(['derived', 'open', 'promoted'] as const).map((c) => (
        <li key={c} data-category={c} className="flex items-center gap-1">
          <Swatch category={c} />
          {CATEGORY_NAMES[c]}
        </li>
      ))}
    </ul>
  );
}

function edgePath(a: Point, b: Point, bend: number): { d: string; label: Point } {
  if (a.x === b.x && a.y === b.y) {
    const r = RADIUS + 10 + bend;
    return { d: `M ${a.x} ${a.y - RADIUS} a ${r / 2} ${r / 2} 0 1 1 ${RADIUS} ${RADIUS}`, label: { x: a.x + r, y: a.y - r } };
  }
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const cx = mx - ((b.y - a.y) / len) * bend;
  const cy = my + ((b.x - a.x) / len) * bend;
  return { d: `M ${a.x} ${a.y} Q ${cx} ${cy} ${b.x} ${b.y}`, label: { x: (mx + cx) / 2, y: (my + cy) / 2 } };
}

/** How far each edge bends, so that several statements between the same two nodes stay apart. */
function bends(edges: GraphEdge[]): Record<string, number> {
  const groups: Record<string, GraphEdge[]> = {};
  for (const e of edges) (groups[[e.subject, e.object].sort().join('\u0000')] ??= []).push(e);
  const out: Record<string, number> = {};
  for (const group of Object.values(groups)) group.forEach((e, i) => (out[e.key] = (i - (group.length - 1) / 2) * 28));
  return out;
}

interface Props {
  graph: Graph;
  positions: Record<string, Point>;
  profile: Profile | null;
  selection: Selection;
  onSelect: (selection: Selection) => void;
}

export function GraphCanvas({ graph, positions, profile, selection, onSelect }: Props) {
  const nodes = Object.values(graph.nodes);
  const edges = Object.values(graph.edges).sort((a, b) => (a.key < b.key ? -1 : 1));
  const points = nodes.map((n) => positions[n.iri] ?? { x: 0, y: 0 });
  const minX = Math.min(...points.map((p) => p.x)) - PAD;
  const minY = Math.min(...points.map((p) => p.y)) - PAD;
  const width = Math.max(...points.map((p) => p.x)) + PAD - minX;
  const height = Math.max(...points.map((p) => p.y)) + PAD - minY;
  const bend = bends(edges);
  const keyed = (e: KeyboardEvent, select: Selection) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelect(select);
    }
  };

  return (
    <svg role="group" aria-label="Graph" viewBox={`${minX} ${minY} ${width} ${height}`} className="h-full w-full" data-testid="graph">
      <g>
        {edges.map((e) => {
          const a = positions[e.subject] ?? { x: 0, y: 0 };
          const b = positions[e.object] ?? { x: 0, y: 0 };
          const { d, label } = edgePath(a, b, bend[e.key] ?? 0);
          const s = CATEGORY_STYLE[e.category];
          const property = termLabel(profile, e.property);
          const selected = selection?.kind === 'edge' && selection.key === e.key;
          return (
            <g
              key={e.key}
              role="button"
              tabIndex={0}
              aria-label={`Edge ${nodeName(graph.nodes[e.subject], e.subject)} ${property} ${nodeName(graph.nodes[e.object], e.object)}`}
              aria-pressed={selected}
              data-category={e.category}
              className="cursor-pointer"
              onClick={() => onSelect({ kind: 'edge', key: e.key })}
              onKeyDown={(k) => keyed(k, { kind: 'edge', key: e.key })}
            >
              <path d={d} fill="none" stroke="transparent" strokeWidth={12} />
              <path d={d} fill="none" stroke={s.stroke} strokeWidth={selected ? s.width + 1.5 : s.width} strokeDasharray={s.dash} data-line />
              <text x={label.x} y={label.y} textAnchor="middle" fontSize={10} fill="var(--muted-foreground)">
                {short(property, 22)}
              </text>
            </g>
          );
        })}
      </g>
      <g>
        {nodes.map((n) => {
          const p = positions[n.iri] ?? { x: 0, y: 0 };
          const name = nodeName(n, n.iri);
          const cls = primaryTypes(profile, n.types).map((t) => termLabel(profile, t)).join(', ');
          const category = n.category ?? 'derived';
          const s = CATEGORY_STYLE[category];
          const selected = selection?.kind === 'node' && selection.iri === n.iri;
          return (
            <g
              key={n.iri}
              role="button"
              tabIndex={0}
              aria-label={`Node ${name}`}
              aria-pressed={selected}
              data-iri={n.iri}
              data-category={n.category ?? undefined}
              className="cursor-pointer"
              onClick={() => onSelect({ kind: 'node', iri: n.iri })}
              onKeyDown={(k) => keyed(k, { kind: 'node', iri: n.iri })}
            >
              <circle
                cx={p.x}
                cy={p.y}
                r={RADIUS}
                fill={n.category === 'promoted' ? 'var(--primary)' : 'var(--surface)'}
                stroke={n.category === null ? (n.iri === graph.start ? 'var(--foreground)' : 'var(--muted-foreground)') : s.stroke}
                strokeWidth={selected ? 4 : n.iri === graph.start ? 3 : 1.5}
                strokeDasharray={n.category === 'open' ? s.dash : undefined}
              />
              <text x={p.x} y={p.y + RADIUS + 13} textAnchor="middle" fontSize={11} fill="var(--foreground)">
                {short(name)}
              </text>
              {cls !== '' && (
                <text x={p.x} y={p.y + RADIUS + 25} textAnchor="middle" fontSize={9} fill="var(--muted-foreground)">
                  {short(cls)}
                </text>
              )}
            </g>
          );
        })}
      </g>
    </svg>
  );
}
