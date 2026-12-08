import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { vaultApi } from './src/dev/vault-api'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // VAULT_* are read by the dev-only vault API, which runs in node and so cannot see
  // `import.meta.env`. Hoisting them into process.env lets `.env.local` configure it the
  // same way everything else here is configured. They are absent from a build, because
  // the plugin that reads them does not run in one.
  const env = loadEnv(mode, process.cwd(), 'VAULT_')
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('VAULT_') && !process.env[k]) process.env[k] = v
  }

  return {
    plugins: [react(), vaultApi()],
    server: {
      // A fixed address for review: http://research-graph.localhost:7373
      //
      // 7373 rather than Vite's own 5173/5174, because those are the first ports every other
      // Vite project on this machine reaches for -- with strictPort a squatter there would stop
      // this server from starting at all, rather than quietly moving it. 7373 is free, is not a
      // registered service, and is clear of Neo4j's 7687 and the local model servers on 8099 /
      // 8102 / 8890.
      //
      // strictPort is the point of pinning: fail loudly rather than drift to 7374 and leave the
      // bookmarked URL pointing at nothing.
      port: 7373,
      strictPort: true,
      // macOS resolves every *.localhost name to 127.0.0.1 with no /etc/hosts entry, so the
      // hostname needs nothing outside this file; allowedHosts is only what stops Vite
      // rejecting that Host header.
      allowedHosts: ['research-graph.localhost', 'research-graph'],
    },
  }
})
