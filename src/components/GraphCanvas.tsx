/**
 * Canvas layer: the only place that may touch sigma.
 *
 * It writes refs and lets the shell's reducers repaint. It never mutates the graph for styling,
 * and it never writes graph coordinates into the camera (see `lib/camera.ts` for why that is a
 * black canvas).
 */
import { useCallback, useEffect, useMemo } from 'react';
import type { MutableRefObject } from 'react';
import {
  ControlsContainer,
  ZoomControl,
  useRegisterEvents,
  useSigma,
} from '@react-sigma/core';
import { API_BASE } from '../lib/api-client';
import { fitView, focusNode, ratioForRadius } from '../lib/camera';
import { ringRadius } from '../lib/focus-physics';
import { useGraphUi } from '../GraphUiContext';
import { useFocusPhysics } from '../hooks/useFocusPhysics';
import { usePhysicsSettings } from '../lib/physics-settings';

/** Camera ratio when flying to a node whose ring cannot be measured. */
const FOCUS_RATIO = 0.12;

/** The emphasised node and its neighbours; `null` means nothing is emphasised. */
export interface FocusRef {
  current: { id: string; neighbours: Set<string> } | null;
}

interface CanvasLayerProps {
  revision: number;
  hoveredRef: MutableRefObject<string | null>;
  focusRef: FocusRef;
  onOpen: (uid: string) => void;
  onClose: () => void;
}

export function CanvasLayer({ revision, hoveredRef, focusRef, onOpen, onClose }: CanvasLayerProps) {
  const sigma = useSigma();
  const registerEvents = useRegisterEvents();
  const { selectedNode, setZoomLevel } = useGraphUi();
  const physics = usePhysicsSettings();

  /** The emphasised neighbourhood: one object per selection, for the reducers and the physics. */
  const focusTarget = useMemo(() => {
    if (!selectedNode) return null;
    const neighbours = new Set<string>();
    for (const r of selectedNode.relationships) {
      neighbours.add(r.source === selectedNode.id ? r.target : r.source);
    }
    return { id: selectedNode.id, neighbours };
  }, [selectedNode]);

  /**
   * Keep the pinned node under the camera while the map rearranges around it.
   *
   * Its graph coordinate never changes, but sigma normalises display coordinates against the
   * graph's bounding box, and clearing the neighbourhood pushes that box outwards -- so the
   * node slides off centre without ever moving. Skipped while the fly-to is animating, so the
   * two do not fight.
   */
  const holdCamera = useCallback(() => {
    if (!focusTarget) return;
    const camera = sigma.getCamera();
    if (camera.isAnimated()) return;
    const display = sigma.getNodeDisplayData(focusTarget.id);
    if (!display || !Number.isFinite(display.x) || !Number.isFinite(display.y)) return;
    const state = camera.getState();
    if (Math.abs(state.x - display.x) < 1e-6 && Math.abs(state.y - display.y) < 1e-6) return;
    camera.setState({ ...state, x: display.x, y: display.y });
  }, [sigma, focusTarget]);

  // Selecting a node pulls its neighbours in around it and pushes the rest clear; clearing the
  // selection walks the map back to the published layout. Hover deliberately does not: moving
  // nodes under the cursor fights the pointer, and the gate holds hover to repaint-only.
  useFocusPhysics({
    graph: sigma.getGraph(),
    focus: focusTarget,
    revision,
    settings: physics,
    onFrame: holdCamera,
  });

  // Handle for the Playwright acceptance gate (SPEC.md "acceptance"): it asserts graph size,
  // position coverage and camera state, none of which are observable from the DOM.
  useEffect(() => {
    (window as unknown as Record<string, unknown>).__kg = { sigma, api: API_BASE, rebuild: 'v2' };
  }, [sigma]);

  useEffect(() => {
    registerEvents({
      enterNode: ({ node }: { node: string }) => {
        hoveredRef.current = node;
        sigma.refresh();
      },
      leaveNode: () => {
        hoveredRef.current = null;
        sigma.refresh();
      },
      clickNode: ({ node }: { node: string }) => onOpen(node),
      clickStage: onClose,
    });
  }, [registerEvents, sigma, hoveredRef, focusRef, onOpen, onClose]);

  // Selection comes from the shell, so list clicks and canvas clicks converge here.
  useEffect(() => {
    if (!focusTarget) {
      focusRef.current = null;
      sigma.refresh();
      return;
    }
    focusRef.current = focusTarget;
    // Frame the ring the physics is about to build, not a fixed zoom: a leaf and a 226-edge hub
    // need views two orders of magnitude apart, and the radius is known before the first frame.
    const radius = physics.enabled ? ringRadius(focusTarget.neighbours.size, physics) : 0;
    const ratio = radius ? ratioForRadius(sigma, focusTarget.id, radius) : null;
    focusNode(sigma, focusTarget.id, { ratio: ratio ?? FOCUS_RATIO });
    sigma.refresh();
  }, [sigma, focusTarget, focusRef, physics]);

  // A new dataset needs re-indexing; the very first one also frames the whole map.
  useEffect(() => {
    if (!revision) return;
    sigma.refresh();
    if (revision === 1) fitView(sigma, 0);
  }, [sigma, revision]);

  useEffect(() => {
    const camera = sigma.getCamera();
    const onUpdated = () => {
      // Rounded, and only on change: an unthrottled setState here is the PAR-62 render storm.
      setZoomLevel(Math.round((1 / camera.getState().ratio) * 100) / 100);
    };
    camera.on('updated', onUpdated);
    return () => {
      camera.off('updated', onUpdated);
    };
  }, [sigma, setZoomLevel]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      if (e.key === 'Escape') onClose();
      else if (e.key === '0') fitView(sigma);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sigma, onClose]);

  return (
    <ControlsContainer position="bottom-right">
      <ZoomControl />
    </ControlsContainer>
  );
}
