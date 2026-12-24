// Where each drawn node sits, from the graph drawing library's force layout. The layout runs to rest at once, with no
// animation, so a drawing depends only on what is drawn. A node already placed starts where it was, and a new node
// starts beside the node it was reached from, so expanding a node does not scatter the rest.
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationNode } from 'd3-force';
import type { Graph } from './graph';

export interface Point {
  x: number;
  y: number;
}

interface LayoutNode extends SimulationNode {
  id: string;
}

const TICKS = 120;

export function layout(graph: Graph, previous: Record<string, Point>): Record<string, Point> {
  const neighbourOf: Record<string, string> = {};
  for (const e of Object.values(graph.edges)) {
    if (!(e.object in neighbourOf)) neighbourOf[e.object] = e.subject;
    if (!(e.subject in neighbourOf)) neighbourOf[e.subject] = e.object;
  }
  const iris = Object.keys(graph.nodes).sort();
  const nodes: LayoutNode[] = iris.map((id, i) => {
    const at = previous[id] ?? previous[neighbourOf[id]];
    const angle = (2 * Math.PI * i) / Math.max(1, iris.length);
    const offset = previous[id] === undefined ? 60 : 0;
    const node: LayoutNode = { id, x: (at?.x ?? 0) + offset * Math.cos(angle), y: (at?.y ?? 0) + offset * Math.sin(angle) };
    if (id === graph.start) {
      node.fx = 0;
      node.fy = 0;
    }
    return node;
  });
  const links = Object.values(graph.edges)
    .filter((e) => e.subject !== e.object)
    .map((e) => ({ source: e.subject, target: e.object }));
  forceSimulation(nodes)
    .force('link', forceLink<LayoutNode>(links).id((n) => n.id).distance(120))
    .force('charge', forceManyBody<LayoutNode>().strength(-320))
    .force('collide', forceCollide<LayoutNode>(36))
    .force('x', forceX<LayoutNode>(0))
    .force('y', forceY<LayoutNode>(0))
    .stop()
    .tick(TICKS);
  return Object.fromEntries(nodes.map((n) => [n.id, { x: n.x ?? 0, y: n.y ?? 0 }]));
}
