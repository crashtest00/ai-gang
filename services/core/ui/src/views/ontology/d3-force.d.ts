// The part of the graph drawing library's interface the layout uses. The library ships no type declarations, and the
// UI adds it as its one dependency, so its types are declared here rather than through a second package.
declare module 'd3-force' {
  export interface SimulationNode {
    index?: number;
    x?: number;
    y?: number;
    vx?: number;
    vy?: number;
    fx?: number | null;
    fy?: number | null;
  }
  export interface SimulationLink<N> {
    source: string | N;
    target: string | N;
  }
  export interface Force<N> {
    (alpha: number): void;
    initialize?(nodes: N[]): void;
  }
  export interface Simulation<N> {
    force(name: string, force: Force<N> | null): this;
    stop(): this;
    tick(iterations?: number): this;
    nodes(): N[];
  }
  export interface LinkForce<N> extends Force<N> {
    id(id: (node: N) => string): this;
    distance(distance: number): this;
  }
  export interface ManyBodyForce<N> extends Force<N> {
    strength(strength: number): this;
  }
  export interface CollideForce<N> extends Force<N> {
    radius(radius: number): this;
  }
  export function forceSimulation<N extends SimulationNode>(nodes: N[]): Simulation<N>;
  export function forceLink<N extends SimulationNode>(links: SimulationLink<N>[]): LinkForce<N>;
  export function forceManyBody<N extends SimulationNode>(): ManyBodyForce<N>;
  export function forceCollide<N extends SimulationNode>(radius?: number): CollideForce<N>;
  export function forceX<N extends SimulationNode>(x?: number): Force<N>;
  export function forceY<N extends SimulationNode>(y?: number): Force<N>;
}
