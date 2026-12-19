import type Sigma from 'sigma';

/**
 * Camera helpers for sigma 3.
 *
 * The trap this exists to avoid: sigma 3 has no `focus()` / `locate()`, and
 * `camera.setState()` / `camera.animate()` take **normalised display coordinates** (~0..1),
 * not graph coordinates. Writing a node's `x`/`y` (here roughly -2000..2000) into the camera
 * parks it outside the stage, so the canvas renders black with no error. That is PAR-21 and
 * PAR-58, and it is what the pre-v2 explorer did at `GraphView.tsx:200`.
 *
 * The coordinates must come from `sigma.getNodeDisplayData()`, which is exactly what the
 * library's own `useCamera().gotoNode()` does. `sigma.normalizationFunction` would also work
 * but is declared `private` in sigma's types, so it is not usable from a typed app.
 */
export interface CameraFocusOptions {
  /** Camera ratio after the move (smaller = closer). Omit to keep the current zoom. */
  ratio?: number;
  duration?: number;
}

const DEFAULT_DURATION = 280;

/**
 * Ease the camera onto a node, optionally zooming. Returns false when the node is not
 * rendered, leaving the current view alone.
 */
export function focusNode(
  sigma: Sigma,
  nodeKey: string | null | undefined,
  options: CameraFocusOptions = {},
): boolean {
  if (!nodeKey) return false;
  const display = sigma.getNodeDisplayData(nodeKey);
  if (!display || !Number.isFinite(display.x) || !Number.isFinite(display.y)) return false;
  const camera = sigma.getCamera();
  const ratio = options.ratio ?? camera.getState().ratio;
  camera.animate(
    { ...camera.getState(), x: display.x, y: display.y, ratio },
    { duration: options.duration ?? DEFAULT_DURATION },
  );
  return true;
}

/**
 * Camera ratio that frames a circle of `radius` graph units around a node.
 *
 * Ratio is not in graph units, and the conversion depends on sigma's private normalisation, so
 * this measures it: a point one radius away from the node is projected to the viewport at the
 * current ratio, and pixels scale with 1/ratio. `fill` is the share of the stage's shorter half
 * the ring should take up.
 *
 * Returns null when the node is not rendered, so the caller can keep its own default.
 */
export function ratioForRadius(
  sigma: Sigma,
  nodeKey: string,
  radius: number,
  fill = 0.78,
): number | null {
  const graph = sigma.getGraph();
  if (!graph.hasNode(nodeKey) || !(radius > 0)) return null;
  const x = graph.getNodeAttribute(nodeKey, 'x') as number;
  const y = graph.getNodeAttribute(nodeKey, 'y') as number;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const centre = sigma.graphToViewport({ x, y });
  const edge = sigma.graphToViewport({ x: x + radius, y });
  const pixels = Math.hypot(edge.x - centre.x, edge.y - centre.y);
  if (!(pixels > 0)) return null;
  const container = sigma.getContainer();
  const wanted = (Math.min(container.clientWidth, container.clientHeight) / 2) * fill;
  const ratio = sigma.getCamera().getState().ratio * (pixels / wanted);
  if (!Number.isFinite(ratio) || ratio <= 0) return null;
  // Floors and ceilings: closer than 0.02 is inside a single node, wider than 1 is further out
  // than the whole map, and neither is a view of a neighbourhood.
  return Math.min(1, Math.max(0.02, ratio));
}

/** Fit the whole graph. */
export function fitView(sigma: Sigma, duration = DEFAULT_DURATION): void {
  const camera = sigma.getCamera();
  if (duration <= 0) {
    // Sigma 3 Camera.animate divides elapsed time by duration. A zero-duration
    // animation can produce NaN when elapsed time is also zero, blanking the canvas.
    camera.setState({ x: 0.5, y: 0.5, ratio: 1, angle: 0 });
    return;
  }
  camera.animatedReset({ duration });
}
