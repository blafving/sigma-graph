/**
 * Focus physics: a local force relaxation that runs only while a node is selected.
 *
 * The map's resting positions are the pipeline's layout (PAR-77) and stay authoritative: this
 * module never recomputes them. It borrows the nodes for as long as a selection lasts, pulls the
 * selected node's neighbours into a ring around it, pushes everything apart so the ring is
 * readable, and eases every node back to its published coordinate on release. A deselect
 * therefore restores the exported layout exactly, which is what `e2e/graph-gate.mjs` asserts.
 *
 * Pure and dependency-free on purpose, like `graph-store.ts`: no sigma, no React, no graphology,
 * so `app/tests` or a node script can step it and assert on the numbers.
 */

/** What a caller must tell us about one node. */
export interface PhysicsNode {
  id: string;
  x: number;
  y: number;
  /**
   * Published position, when the node is already displaced by an earlier selection. Without it
   * a second selection would capture the first one's arrangement as home and the map would
   * never find its way back to the exported layout.
   */
  hx?: number;
  hy?: number;
  /** Degree, used to weight repulsion: hubs claim more room than leaves. */
  degree: number;
}

export interface PhysicsTuning {
  /** Spring pulling a neighbour toward the selected node. */
  attraction: number;
  /** Antigravity between nodes in the cluster, in graph units cubed. */
  repulsion: number;
  /** Rest radius of the neighbour ring at low degree, in graph units. */
  spread: number;
  /**
   * Size of the disc cleared of unrelated nodes, as a multiple of the ring radius: the cleared
   * radius is `(1 + 0.45 * halo)` ring radii. 0 leaves every unrelated node where it is.
   */
  halo: number;
  /**
   * Velocity retained per 60Hz tick. This is the friction, and it decides whether the cluster
   * lands in a second or wobbles: with a spring constant k, motion is critically damped near
   * retained = exp(-2*sqrt(k)/60). Over about 0.85 the ring oscillates before it settles.
   */
  damping: number;
}

/**
 * Measured, not guessed: `attraction` sets the ring's natural frequency, so under about 40 a
 * cluster takes five seconds to arrive. At 70 with `damping` 0.72 a leaf lands in 81 ticks and
 * a 24-neighbour node in 88 (1.4s at 60Hz); the degree-192 hub takes 275. `repulsion` buys
 * spacing on the ring -- at 192 neighbours it is the difference between an 18-unit and a
 * 30-unit gap, against a map whose median spacing is about 30.
 */
export const DEFAULT_TUNING: PhysicsTuning = {
  attraction: 70,
  repulsion: 150000,
  spread: 130,
  halo: 1,
  damping: 0.72,
};

/** Separation floor: two nodes on top of each other would otherwise divide by zero. */
const MIN_DIST = 8;
/**
 * Extra stiffness on the inside of the ring. The spring is deliberately asymmetric: a
 * neighbour further out than the rest radius is only gently reeled in, but one inside it is
 * pushed out hard. Symmetric springs let a dense neighbourhood settle with some members almost
 * on top of the selected node -- measured at 179 units against a 545-unit ring -- which is the
 * one place on the map where labels must not collide.
 */
const INNER_STIFFNESS = 2.6;
/** Graph units per second. A node that outruns this tears the map apart visually. */
const MAX_SPEED = 900;
/**
 * Top speed, in graph units per second, below which the cluster counts as settled. The map
 * spans about 4,000 units, so a few units per second is motion nobody can see, and the long
 * tail under that would keep a requestAnimationFrame loop alive for minutes.
 *
 * The fastest body, not the mean: a cluster of 24 inside a map of 1,400 moves the mean by
 * almost nothing, so a mean criterion declares a cluster settled while it is still flying.
 */
const SETTLE_SPEED = 6;
/**
 * Ticks before the settle test is allowed to fire. Velocity builds up over several frames, so
 * a cold start is always below the threshold on its way up, not on its way down.
 */
const MIN_TICKS = 20;
/**
 * Spring holding an unrelated node at the place the clearance map sends it. Stiff on purpose:
 * this is the force that empties the neighbourhood, and anything gentle just leans. 95 is
 * about critical damping at the default friction -- the evacuation is overdamped and slow
 * below it (26 took 283 frames to clear a 163-edge node's disc, 95 takes 153) and buys nothing
 * above it.
 */
const CLEAR_SPRING = 95;
/**
 * Outer edge of the clearance, as a multiple of its inner edge. Inside the inner radius
 * everything is evacuated; between the two, nodes are squeezed outward by a shrinking amount;
 * beyond it nothing moves at all. The map is continuous at both ends, so no node jumps and the
 * ones far from the selection never notice.
 */
const CLEAR_OUTER = 2.2;
/** Within this distance of home, a releasing node is snapped and declared done. */
const HOME_EPSILON = 0.4;
/** Fraction of the remaining gap closed per second while releasing. */
const HOME_RATE = 7;
/** Arc wanted between two neighbours on the ring, as a fraction of `spread`. */
const ARC = 0.38;
/**
 * Weight of the force that evens out angular crowding, relative to the radial spring.
 *
 * Radial springs and repulsion alone leave the ring lopsided: neighbours keep whatever bearing
 * they had on the map, so NVIDIA's 163 neighbours measured 24 units between the tightest pair
 * while 158 degrees of the ring stood empty. With this force the same ring closes to a widest
 * empty wedge of 2 degrees and a 32-unit gap. Measured over a ring whose members all start
 * inside one 120-degree arc, the worst case there is: 0.3 arranges it in 482 frames, 0.8 in
 * 236, 1.2 in 176, and 1.6 buys almost nothing more while the ring starts to breathe radially.
 */
const TANGENT_WEIGHT = 1.2;
/** Below this many neighbours there is no crowding to even out, and the ring is left alone. */
const TANGENT_MIN_RING = 5;
/**
 * Dead zone for the evening force, as a share of the ring's mean gap. Without it the ring
 * never stops: the imbalance decays towards zero but never reaches it, so the nodes creep
 * around the circle for minutes at a speed too low to see and too high to call settled.
 */
const TANGENT_DEAD_ZONE = 0.12;
/**
 * Viscous damping on motion along the ring. The evening force is recomputed from the angles it
 * has just changed, which on its own chatters: a node overshoots, the imbalance reverses, and
 * the ring creeps for minutes. Damping the tangential component of velocity, rather than
 * weakening the force, kills the creep without slowing the arrangement.
 */
const TANGENT_DAMP = 9;
/**
 * Cap on how far the arc rule may stretch the ring past the square-root rule. Without it a
 * 226-neighbour node asks for a 1,775-unit radius on a map that is 2,000 units from the middle
 * to the edge: the ring stops being a neighbourhood and becomes the whole screen.
 */
const MAX_WIDENING = 1.6;

/**
 * Rest radius of the ring for a neighbourhood of `count`.
 *
 * Two rules, because one does not cover both ends. The square-root rule keeps small
 * neighbourhoods compact and legible. The arc rule asks for the radius that would leave a
 * fixed gap between neighbours, which is what crowding actually depends on, and takes over
 * once the ring has enough members to be crowded - up to the cap.
 *
 * Exported because the camera has to frame the ring before the physics has drawn it.
 */
export function ringRadius(count: number, tuning: PhysicsTuning): number {
  const ring = Math.max(0, count);
  const base = tuning.spread * (0.8 + Math.sqrt(ring) / 4);
  const arcBased = (ring * tuning.spread * ARC) / (2 * Math.PI);
  return Math.min(Math.max(base, arcBased), base * MAX_WIDENING);
}

interface Body {
  id: string;
  /** Position in `bodies`, so the force arrays are indexed without a lookup. */
  i: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Published position: where this node belongs when nothing is selected. */
  hx: number;
  hy: number;
  /** Repulsion weight, from degree. */
  w: number;
  /** Where the clearance map sends this body while the selection lasts. Unused when active. */
  tx: number;
  ty: number;
  /** In the selected node's neighbourhood. */
  active: boolean;
}

export type Phase = 'focus' | 'release';

export interface StepResult {
  /** Speed of the fastest moving body, in graph units per second. */
  speed: number;
  /** True once nothing is moving: during release, also means every node is home. */
  settled: boolean;
}

/**
 * One run of the simulation: a focus, its neighbours, and every other positioned node.
 *
 * Construction captures home positions, so the caller must build a new instance whenever the
 * dataset changes (a filter toggle re-fills the graph with fresh coordinates).
 */
export class FocusPhysics {
  private readonly bodies: Body[] = [];
  private readonly index = new Map<string, Body>();
  private readonly active: Body[] = [];
  private readonly clusterEdges: Array<[Body, Body]> = [];
  private readonly pinned: Body | null = null;
  private readonly tuning: PhysicsTuning;
  /** Rest radius of the ring, derived from how many neighbours have to fit on it. */
  private readonly restRadius: number;
  private phase: Phase = 'focus';
  private ticks = 0;
  /** Scratch for the angular pass: the ring's members, re-sorted by bearing each tick. */
  private readonly ring: Array<{ body: Body; angle: number }> = [];

  constructor(options: {
    nodes: Iterable<PhysicsNode>;
    /** Selected node; it is pinned, so the camera that framed it keeps pointing at it. */
    focus: string;
    neighbours: Set<string>;
    /** Edges among focus + neighbours, so sub-clusters hold together on the ring. */
    edges?: Iterable<[string, string]>;
    tuning?: Partial<PhysicsTuning>;
  }) {
    this.tuning = { ...DEFAULT_TUNING, ...options.tuning };
    for (const n of options.nodes) {
      if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) continue;
      const active = n.id === options.focus || options.neighbours.has(n.id);
      const body: Body = {
        id: n.id,
        i: this.bodies.length,
        x: n.x,
        y: n.y,
        vx: 0,
        vy: 0,
        hx: Number.isFinite(n.hx) ? (n.hx as number) : n.x,
        hy: Number.isFinite(n.hy) ? (n.hy as number) : n.y,
        w: Math.sqrt(Math.max(1, n.degree) + 1),
        tx: n.x,
        ty: n.y,
        active,
      };
      this.bodies.push(body);
      this.index.set(n.id, body);
      if (active) this.active.push(body);
    }
    this.pinned = this.index.get(options.focus) ?? null;
    for (const [a, b] of options.edges ?? []) {
      const ba = this.index.get(a);
      const bb = this.index.get(b);
      if (ba && bb && ba.active && bb.active && ba !== bb) this.clusterEdges.push([ba, bb]);
    }
    this.restRadius = ringRadius(Math.max(0, this.active.length - 1), this.tuning);
    for (const b of this.active) if (b !== this.pinned) this.ring.push({ body: b, angle: 0 });
    this.mapClearance();
  }

  /**
   * Where each unrelated node sits while the selection lasts.
   *
   * A radial expansion about the selected node, computed from published positions so it is the
   * same every time the same node is selected. Everything inside `inner` is pushed out to at
   * least `inner`; everything between `inner` and `outer` is squeezed outward by a shrinking
   * amount; everything beyond `outer` is left exactly where the pipeline put it. Bearings are
   * preserved, so the map around the cleared disc still reads the way it did -- a node that was
   * north-west of the selection is still north-west of it, only further away.
   *
   * The alternative, a hard floor that parks everything inside the disc on its rim, piles a
   * wall of nodes around the neighbourhood that is worse to read than the clutter it replaced.
   */
  private mapClearance(): void {
    const focus = this.pinned;
    if (!focus || this.tuning.halo <= 0) return;
    const inner = this.restRadius * (1 + 0.45 * this.tuning.halo);
    const outer = inner * CLEAR_OUTER;
    for (const b of this.bodies) {
      if (b.active) continue;
      const dx = b.hx - focus.hx;
      const dy = b.hy - focus.hy;
      const d = Math.hypot(dx, dy);
      if (d >= outer) continue;
      const wanted = inner + (outer - inner) * (d / outer);
      if (d > MIN_DIST) {
        const k = wanted / d;
        b.tx = focus.hx + dx * k;
        b.ty = focus.hy + dy * k;
      } else {
        // Sitting on the selected node: no bearing to keep, so pick one from its own identity
        // and stay deterministic about it.
        const angle = (b.i % 360) * (Math.PI / 180);
        b.tx = focus.hx + Math.cos(angle) * wanted;
        b.ty = focus.hy + Math.sin(angle) * wanted;
      }
    }
  }

  /** Nodes that have moved away from their published position. */
  get moved(): number {
    let n = 0;
    for (const b of this.bodies) if (Math.abs(b.x - b.hx) > HOME_EPSILON || Math.abs(b.y - b.hy) > HOME_EPSILON) n += 1;
    return n;
  }

  get settled(): boolean {
    return this.phase === 'release' && this.moved === 0;
  }

  /** Stop holding the cluster; from here every node eases back to its published position. */
  release(): void {
    this.phase = 'release';
  }

  /** Current position of every node, for the caller to write back. */
  forEach(fn: (id: string, x: number, y: number) => void): void {
    for (const b of this.bodies) fn(b.id, b.x, b.y);
  }

  /** Advance by `dt` seconds. */
  step(dt: number): StepResult {
    this.ticks += 1;
    if (this.phase === 'release') return this.stepHome(dt);
    const r = this.stepFocus(dt);
    return this.ticks < MIN_TICKS ? { speed: r.speed, settled: false } : r;
  }

  private stepHome(dt: number): StepResult {
    const t = Math.min(1, dt * HOME_RATE);
    let moving = 0;
    for (const b of this.bodies) {
      const dx = b.hx - b.x;
      const dy = b.hy - b.y;
      if (Math.abs(dx) <= HOME_EPSILON && Math.abs(dy) <= HOME_EPSILON) {
        // Snap, so a released map is the published layout to the last decimal and not an
        // asymptotic approximation of it.
        b.x = b.hx;
        b.y = b.hy;
        b.vx = 0;
        b.vy = 0;
        continue;
      }
      moving += 1;
      b.x += dx * t;
      b.y += dy * t;
    }
    return { speed: moving, settled: moving === 0 };
  }

  private stepFocus(dt: number): StepResult {
    const { attraction, repulsion, damping } = this.tuning;
    const focus = this.pinned;
    if (!focus) return { speed: 0, settled: true };

    const fx = new Float64Array(this.bodies.length);
    const fy = new Float64Array(this.bodies.length);
    const at = this.active;

    // 1. Each neighbour on a spring to the selected node. Hooke, not gravity: a neighbour that
    //    is already at the rest radius is pushed neither in nor out, so the ring holds its shape
    //    instead of collapsing onto the focus.
    for (let i = 0; i < at.length; i += 1) {
      const b = at[i];
      if (b === focus) continue;
      const dx = focus.x - b.x;
      const dy = focus.y - b.y;
      const d = Math.max(MIN_DIST, Math.hypot(dx, dy));
      const delta = d - this.restRadius;
      const pull = (attraction * delta * (delta < 0 ? INNER_STIFFNESS : 1)) / d;
      fx[b.i] += dx * pull;
      fy[b.i] += dy * pull;
    }

    // 2. Antigravity inside the cluster: every pair pushes, so the ring spreads out and labels
    //    stop stacking. Quadratic over the cluster only -- the degree-192 hub is 37k pairs,
    //    which is nothing, where the whole map would be 2M.
    for (let i = 0; i < at.length; i += 1) {
      const a = at[i];
      const ia = a.i;
      for (let j = i + 1; j < at.length; j += 1) {
        const b = at[j];
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < MIN_DIST * MIN_DIST) {
          // Coincident nodes have no direction to separate along; give them one.
          dx = (a.x - b.x) || (i - j) * 0.5;
          dy = (a.y - b.y) || 0.5;
          d2 = MIN_DIST * MIN_DIST;
        }
        const d = Math.sqrt(d2);
        const push = (repulsion * a.w * b.w) / (d2 * d);
        const ib = b.i;
        fx[ia] += dx * push;
        fy[ia] += dy * push;
        fx[ib] -= dx * push;
        fy[ib] -= dy * push;
      }
    }

    // 3. Links between neighbours, so a neighbourhood that is itself connected groups along the
    //    ring. Weak, and with a rest length close to the ring's own radius: a stronger version
    //    (0.4, resting at 0.55 of the radius) dragged linked pairs off the ring and towards the
    //    middle -- NVIDIA's nearest neighbour sat at 257 units against a ring at 836.
    for (const [a, b] of this.clusterEdges) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.max(MIN_DIST, Math.hypot(dx, dy));
      const rest = this.restRadius * 0.9;
      const pull = (attraction * 0.2 * (d - rest)) / d;
      const ia = a.i;
      const ib = b.i;
      fx[ia] += dx * pull;
      fy[ia] += dy * pull;
      fx[ib] -= dx * pull;
      fy[ib] -= dy * pull;
    }

    // 4. Even out the ring. Each neighbour is sprung toward the bearing it would have if the
    //    ring were evenly spaced, in the rotational order the map already put them in, and the
    //    ring as a whole is kept at the orientation it already has.
    //
    //    An earlier version pushed each neighbour toward whichever of its two angular
    //    neighbours had more room. That is the more local, more physical rule, and it is far
    //    too slow: spacing then travels around the ring by diffusion, so a 44-edge node whose
    //    neighbours all started within 120 degrees was still rotating into the empty side a
    //    thousand frames later, at 2.6 degrees a second. Solving for the target bearing
    //    directly arranges the same ring in well under a second, and the order is preserved,
    //    so it still reads in the same rotational order as the map it came from.
    if (at.length - 1 >= TANGENT_MIN_RING) {
      const ring = this.ring;
      for (const r of ring) {
        const b = r.body;
        r.angle = Math.atan2(b.y - focus.y, b.x - focus.x);
      }
      ring.sort((p, q) => p.angle - q.angle);
      const n = ring.length;
      const stepAngle = (2 * Math.PI) / n;
      // Circular mean of each member's offset from its slot, so the even ring is rotated to sit
      // where this one already is instead of snapping to an arbitrary zero.
      let sin = 0;
      let cos = 0;
      for (let i = 0; i < n; i += 1) {
        const residual = ring[i].angle - i * stepAngle;
        sin += Math.sin(residual);
        cos += Math.cos(residual);
      }
      const origin = Math.atan2(sin, cos);
      const deadZone = stepAngle * TANGENT_DEAD_ZONE;
      for (let i = 0; i < n; i += 1) {
        const b = ring[i].body;
        let err = origin + i * stepAngle - ring[i].angle;
        // Shortest way round, so a node never takes the long way to its own slot.
        err = Math.atan2(Math.sin(err), Math.cos(err));
        if (Math.abs(err) < deadZone) continue;
        const dx = b.x - focus.x;
        const dy = b.y - focus.y;
        const d = Math.hypot(dx, dy);
        if (d < MIN_DIST) continue;
        // The angular error as an arc length, so this is in the same units as the radial
        // spring's displacement and the two weights are comparable.
        const tx = -dy / d;
        const ty = dx / d;
        const alongRing = b.vx * tx + b.vy * ty;
        const push = attraction * TANGENT_WEIGHT * err * d - TANGENT_DAMP * alongRing;
        fx[b.i] += tx * push;
        fy[b.i] += ty * push;
      }
    }

    // 5. Clear the neighbourhood. Everything unrelated is sprung toward a position computed
    //    once per selection, not nudged by a force that an anchor can out-pull: the first
    //    version balanced an outward push against a tether home and moved an unrelated node
    //    about 28 units, which is not leaving the vicinity, it is leaning away from it.
    for (let i = 0; i < this.bodies.length; i += 1) {
      const b = this.bodies[i];
      if (b.active) continue;
      fx[i] += (b.tx - b.x) * CLEAR_SPRING;
      fy[i] += (b.ty - b.y) * CLEAR_SPRING;
    }

    // 6. Integrate. Damped, speed-capped, and NaN-guarded: a node without finite coordinates
    //    punches a hole through sigma's renderer, and the gate counts non-finite positions.
    let fastest = 0;
    for (let i = 0; i < this.bodies.length; i += 1) {
      const b = this.bodies[i];
      if (b === focus) continue;
      let vx = (b.vx + fx[i] * dt) * damping;
      let vy = (b.vy + fy[i] * dt) * damping;
      const speed = Math.hypot(vx, vy);
      if (speed > MAX_SPEED) {
        vx = (vx / speed) * MAX_SPEED;
        vy = (vy / speed) * MAX_SPEED;
      }
      if (!Number.isFinite(vx) || !Number.isFinite(vy)) {
        vx = 0;
        vy = 0;
      }
      b.vx = vx;
      b.vy = vy;
      const nx = b.x + vx * dt;
      const ny = b.y + vy * dt;
      if (Number.isFinite(nx) && Number.isFinite(ny)) {
        b.x = nx;
        b.y = ny;
      }
      const v2 = vx * vx + vy * vy;
      if (v2 > fastest) fastest = v2;
    }
    const top = Math.sqrt(fastest);
    return { speed: top, settled: top < SETTLE_SPEED };
  }
}
