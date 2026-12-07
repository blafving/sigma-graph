import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // A fixed address for review: http://research-graph.localhost:7373
    //
    // 7373 rather than Vite's own 5173/5174, because those are the first ports every other
    // Vite project on this machine reaches for -- with strictPort a squatter there would stop
    // this server from starting at all, rather than quietly moving it. 7373 is free, is not a
    // registered service, and is clear of Neo4j's 7687 and the local model servers on 8099 /
    // 8102 / 8890.
    //
    // strictPort is the point of pinning: if the port is taken, fail loudly instead of
    // drifting to 7374 and leaving the bookmarked URL pointing at nothing.
    port: 7373,
    strictPort: true,
    // macOS resolves every *.localhost name to 127.0.0.1 with no /etc/hosts entry, so the
    // hostname needs nothing outside this file; allowedHosts is only what stops Vite
    // rejecting that Host header.
    allowedHosts: ['research-graph.localhost', 'research-graph'],
  },
})
