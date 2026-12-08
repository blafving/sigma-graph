import { useEffect, useRef } from 'react';

/**
 * Listen to the dev server's event stream.
 *
 * A rebuild takes about seven seconds, so a save cannot wait for it and the page cannot know
 * when it finished by itself. The server pushes a `graph` event when a new one is ready and
 * the map reloads then -- no polling, and no guessing at a delay that would be wrong on a
 * slower machine.
 *
 * Does nothing outside `vite dev`: there is no such endpoint on the published site, and
 * `import.meta.env.DEV` is replaced at build time so this collapses to a constant.
 */
export function useVaultEvents(handlers: {
  onGraph?: (version: number, ms: number) => void;
  onSession?: (session: unknown) => void;
}) {
  // Held in a ref so a re-render with new inline callbacks does not tear down the stream.
  // Updated in an effect rather than during render: a ref write while rendering is exactly
  // the kind of thing that makes a component miss an update.
  const ref = useRef(handlers);
  useEffect(() => { ref.current = handlers; }, [handlers]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;

    let source: EventSource | null = null;
    try {
      source = new EventSource('/api/events');
    } catch {
      return; // no stream, no live updates; the app is otherwise unaffected
    }

    const onGraph = (e: MessageEvent) => {
      try {
        const d = JSON.parse(e.data) as { version: number; ms: number };
        ref.current.onGraph?.(d.version, d.ms);
      } catch { /* a malformed frame is not worth breaking the page over */ }
    };
    const onSession = (e: MessageEvent) => {
      try { ref.current.onSession?.(JSON.parse(e.data)); } catch { /* ignore */ }
    };

    source.addEventListener('graph', onGraph);
    source.addEventListener('session', onSession);
    return () => {
      source?.removeEventListener('graph', onGraph);
      source?.removeEventListener('session', onSession);
      source?.close();
    };
  }, []);
}
