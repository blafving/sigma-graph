/**
 * Drives `lib/focus-physics` from a selection, and writes the result back to the graph.
 *
 * Two rules keep this compatible with a map whose positions are computed by the pipeline:
 *
 * 1. Nothing moves until a node is selected, and the selected node itself is pinned. A cold
 *    map is therefore the exported layout, which is what the gate samples, and the camera that
 *    framed the selection keeps pointing at it.
 * 2. Home is the published coordinate, captured per dataset, not whatever the last cluster
 *    left behind. Clearing the selection eases every node back to it and snaps the last half
 *    unit, so a released map is the exported layout to the last decimal.
 *
 * Positions go in through `updateEachNodeAttributes` with an `x`/`y` hint: one graph event per
 * frame, which sigma turns into one partial render. Writing node by node would emit 1,400
 * events a frame and is how a render storm starts (PAR-62).
 */
import { useEffect, useRef, useState } from 'react';
import type Graph from 'graphology';
import { FocusPhysics, type PhysicsNode } from '../lib/focus-physics';
import type { PhysicsSettings } from '../lib/physics-settings';

/** Simulation seconds per frame, clamped: a backgrounded tab must not integrate a 2s step. */
const MIN_DT = 1 / 120;
const MAX_DT = 1 / 30;
/**
 * Frames a cluster may run before it is left as it stands. The 192-neighbour hub needs 275 to
 * settle; this is the budget for one that never would.
 */
const MAX_FOCUS_FRAMES = 900;

export interface FocusTarget {
  id: string;
  neighbours: Set<string>;
}

/**
 * @param revision bumped by `useGraphData` on every load; a new dataset means new home
 *                 positions, so the captured map is rebuilt and any run is abandoned.
 */
export function useFocusPhysics(options: {
  graph: Graph;
  focus: FocusTarget | null;
  revision: number;
  settings: PhysicsSettings;
  /**
   * Called after each frame is written. The canvas uses it to hold the camera on the pinned
   * node: the node does not move, but emptying the disc around it grows the graph's bounding
   * box, and sigma normalises display coordinates against that box -- so a fixed graph
   * position slides across the screen. Measured at 31px during one run, which is drift the
   * acceptance gate tolerates and a reader does not.
   */
  onFrame?: () => void;
}): boolean {
  const { graph, focus, revision, settings, onFrame } = options;
  const homeRef = useRef<Map<string, [number, number]>>(new Map());
  const [running, setRunning] = useState(false);

  // Home positions, straight off the load. A filter toggle re-fills the graph, so this is
  // keyed on the revision and never on the selection.
  useEffect(() => {
    const home = new Map<string, [number, number]>();
    graph.forEachNode((node, attrs) => {
      const x = attrs.x as number;
      const y = attrs.y as number;
      if (Number.isFinite(x) && Number.isFinite(y)) home.set(node, [x, y]);
    });
    homeRef.current = home;
  }, [graph, revision]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    // Someone who asked their system for less motion gets the still map, not a slower one.
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    if (still || !settings.enabled) {
      restore(graph, homeRef.current);
      return;
    }

    const home = homeRef.current;
    const nodes: PhysicsNode[] = [];
    graph.forEachNode((node, attrs) => {
      const x = attrs.x as number;
      const y = attrs.y as number;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const h = home.get(node);
      nodes.push({
        id: node,
        x,
        y,
        hx: h ? h[0] : x,
        hy: h ? h[1] : y,
        degree: (attrs.degree as number) ?? graph.degree(node),
      });
    });
    if (!nodes.length) return;

    const target = focus && graph.hasNode(focus.id) ? focus : null;
    const neighbours = new Set<string>();
    if (target) for (const id of target.neighbours) if (graph.hasNode(id)) neighbours.add(id);

    // Links inside the cluster, so a neighbourhood that is itself connected lands as a shape
    // rather than an evenly spaced ring.
    const edges: Array<[string, string]> = [];
    if (target) {
      graph.forEachEdge((_edge, _attrs, source, dest) => {
        const a = source === target.id || neighbours.has(source);
        const b = dest === target.id || neighbours.has(dest);
        if (a && b) edges.push([source, dest]);
      });
    }

    const sim = new FocusPhysics({
      nodes,
      focus: target ? target.id : '',
      neighbours,
      edges,
      tuning: settings,
    });
    // No selection: this instance exists only to walk the map home from wherever the last one
    // left it. With nothing displaced it settles on its first frame and never paints.
    if (!target) sim.release();

    const buffer = new Map<string, [number, number]>();
    let frame = 0;
    let last = performance.now();
    let raf = 0;
    let live = true;
    setRunning(true);

    const tick = (now: number) => {
      if (!live) return;
      const dt = Math.min(MAX_DT, Math.max(MIN_DT, (now - last) / 1000));
      last = now;
      frame += 1;
      const { settled } = sim.step(dt);
      buffer.clear();
      sim.forEach((id, x, y) => buffer.set(id, [x, y]));
      graph.updateEachNodeAttributes(
        (node, attrs) => {
          const p = buffer.get(node);
          if (!p) return attrs;
          attrs.x = p[0];
          attrs.y = p[1];
          return attrs;
        },
        { attributes: ['x', 'y'] },
      );
      onFrame?.();
      if (settled || frame > MAX_FOCUS_FRAMES) {
        setRunning(false);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    return () => {
      live = false;
      cancelAnimationFrame(raf);
      setRunning(false);
    };
  }, [graph, focus, revision, settings, onFrame]);

  return running;
}

/** Put every node back on its published coordinate, with no animation. */
function restore(graph: Graph, home: Map<string, [number, number]>): void {
  if (!home.size) return;
  let moved = 0;
  graph.forEachNode((node, attrs) => {
    const h = home.get(node);
    if (h && (attrs.x !== h[0] || attrs.y !== h[1])) moved += 1;
  });
  if (!moved) return;
  graph.updateEachNodeAttributes(
    (node, attrs) => {
      const h = home.get(node);
      if (!h) return attrs;
      attrs.x = h[0];
      attrs.y = h[1];
      return attrs;
    },
    { attributes: ['x', 'y'] },
  );
}
