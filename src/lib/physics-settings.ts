/**
 * Live tuning for the focus physics, shared between the settings dialog and the canvas.
 *
 * A module store rather than context: the canvas is the only reader, the dialog the only
 * writer, and routing four sliders through `GraphUiContext` would re-render the shell (and so
 * the sidebars and the panel) on every drag. There is no persistence here on purpose - the
 * explorer keeps no browser storage, so a reload is the documented way back to the defaults.
 */
import { useSyncExternalStore } from 'react';
import { DEFAULT_TUNING, type PhysicsTuning } from './focus-physics';

export interface PhysicsSettings extends PhysicsTuning {
  /** Off leaves the published layout untouched: selection only dims, as it did before. */
  enabled: boolean;
}

export const DEFAULT_SETTINGS: PhysicsSettings = { enabled: true, ...DEFAULT_TUNING };

let state: PhysicsSettings = DEFAULT_SETTINGS;
const listeners = new Set<() => void>();

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getPhysicsSettings(): PhysicsSettings {
  return state;
}

export function setPhysicsSettings(patch: Partial<PhysicsSettings>): void {
  state = { ...state, ...patch };
  for (const fn of listeners) fn();
}

export function resetPhysicsSettings(): void {
  setPhysicsSettings(DEFAULT_SETTINGS);
}

/** Identity changes only when a value changes, so this is safe in a dependency array. */
export function usePhysicsSettings(): PhysicsSettings {
  return useSyncExternalStore(subscribe, getPhysicsSettings, getPhysicsSettings);
}
