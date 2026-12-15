import { useCallback, useEffect, useState } from 'react';

/**
 * Whether this page can write notes, and how.
 *
 * - `dev`: a local `vite dev` server whose `/api/*` plugin writes the vault on disk and commits.
 *   That plugin is `apply: 'serve'`, so it does not exist in a build.
 * - `overlay`: the deployed site, where Firebase Hosting rewrites `/api/*` and `/_gate/*` to the
 *   graph-write-gate service on Cloud Run. Edits are saved to its Firestore overlay, not to the
 *   vault; `gate/pull-overlay.js` brings them into a vault checkout. Editable only when the gate
 *   says it serves the editor (`/api/health`) *and* you are signed in (`/_gate/whoami`).
 */
export interface VaultStatus {
  editable: boolean;
  mode?: 'dev' | 'overlay';
  vault?: string;
  repo?: string;
  branch?: string | null;
  /** On main/master a commit is refused: a push of it publishes the vault. */
  protectedBranch?: boolean;
  /** False means a merge will fall back to the line-based one and mangle frontmatter. */
  mergeDriver?: boolean;
}

/** Ask the server, and return what it said. No state, so it is safe to call anywhere. */
async function probe(): Promise<VaultStatus> {
  // import.meta.env.DEV is replaced at build time, so a build carries only the gate branch and
  // a dev server only the plugin branch.
  if (!import.meta.env.DEV) return probeGate();
  try {
    const r = await fetch('/api/health', { headers: { Accept: 'application/json' } });
    if (!r.ok) return { editable: false };
    // The deployed site rewrites every unknown path to index.html, so a 200 here can still
    // be the SPA shell. Content-type is what distinguishes a real answer from that.
    const ct = r.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return { editable: false };
    const d = await r.json();
    return d && d.ok ? { ...d, mode: 'dev' } : { editable: false };
  } catch {
    return { editable: false };
  }
}

/** The deployed site: the gate must serve the editor, and you must hold a session. */
async function probeGate(): Promise<VaultStatus> {
  const json = async (url: string) => {
    try {
      // No Accept header: the gate answers JSON anyway, and a static server without the gate
      // (vite preview, the e2e gate) then serves the SPA shell instead of logging a 404.
      const r = await fetch(url, { credentials: 'same-origin' });
      // Without the Hosting rewrites these paths fall through to the SPA shell with a 200;
      // only a JSON answer is the gate's.
      if (!r.ok || !(r.headers.get('content-type') || '').includes('application/json')) return null;
      return await r.json();
    } catch {
      return null;
    }
  };
  const health = await json('/api/health');
  if (!(health && health.ok && health.editable)) return { editable: false };
  const me = await json('/_gate/whoami');
  const editable = Boolean(me && me.email);
  return editable ? { editable: true, mode: 'overlay' } : { editable: false };
}

/** Fired by the auth hook when the session changes without a page load (sign-out). */
export const AUTH_CHANGED_EVENT = 'gate-auth-changed';

export function useVaultStatus() {
  const [status, setStatus] = useState<VaultStatus>({ editable: false });

  const recheck = useCallback(async () => setStatus(await probe()), []);

  useEffect(() => {
    let live = true;
    const check = () => probe().then((d) => { if (live) setStatus(d); });
    void check();
    window.addEventListener(AUTH_CHANGED_EVENT, check);
    return () => { live = false; window.removeEventListener(AUTH_CHANGED_EVENT, check); };
  }, []);

  return { status, recheck };
}
