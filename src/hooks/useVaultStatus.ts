import { useCallback, useEffect, useState } from 'react';

/**
 * Whether this page is being served by a local dev server that can write to the vault.
 *
 * On the deployed site `/api/health` does not exist -- the plugin that serves it is
 * `apply: 'serve'`, so it is not in a build -- and the fetch fails or returns the SPA shell.
 * Either way `editable` stays false and no edit affordance is drawn.
 */
export interface VaultStatus {
  editable: boolean;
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
  // Never even ask in a build. import.meta.env.DEV is replaced at build time, so this whole
  // function collapses to `return { editable: false }` in the bundle -- no request, and so no
  // 404 logged on every page load of the deployed site, which is what the gate caught.
  if (!import.meta.env.DEV) return { editable: false };
  try {
    const r = await fetch('/api/health', { headers: { Accept: 'application/json' } });
    if (!r.ok) return { editable: false };
    // The deployed site rewrites every unknown path to index.html, so a 200 here can still
    // be the SPA shell. Content-type is what distinguishes a real answer from that.
    const ct = r.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return { editable: false };
    const d = await r.json();
    return d && d.ok ? d : { editable: false };
  } catch {
    return { editable: false };
  }
}

export function useVaultStatus() {
  const [status, setStatus] = useState<VaultStatus>({ editable: false });

  const recheck = useCallback(async () => setStatus(await probe()), []);

  useEffect(() => {
    let live = true;
    probe().then((d) => { if (live) setStatus(d); });
    return () => { live = false; };
  }, []);

  return { status, recheck };
}
