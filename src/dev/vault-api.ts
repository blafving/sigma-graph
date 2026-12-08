import type { Plugin, ViteDevServer } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The vault write path -- local only, and structurally absent from a build.
 *
 * `apply: 'serve'` is the whole security model. `vite build` never runs this plugin, so the
 * bundle Firebase serves has no write endpoint to find; the published site stays the static,
 * backend-free thing `19862f3` deliberately made it when it retired the Cloud Run API.
 *
 * All YAML work happens in `app/note_edit.py`, not here. The vault's contract is that its
 * frontmatter parses with PyYAML, so there is exactly one parser and it is the pipeline's.
 * This file is an HTTP shim over that script plus git, and nothing else.
 *
 * Three things happen on a write, and only the first is awaited by the client:
 *
 *   1. the note is rewritten on disk, atomically
 *   2. the edit joins the current *commit session* -- one commit per editing session, grown
 *      by amending, rather than one commit per autosave
 *   3. a rebuild of the graph is scheduled in the background, and connected clients are told
 *      when a new one is ready, over /api/events
 *
 * Configure with (all optional, sensible defaults relative to the sigma checkout):
 *   VAULT_ROOT             the vault to edit             default ../research_vault
 *   VAULT_APP              where note_edit.py lives      default ../app
 *   VAULT_PYTHON           interpreter with PyYAML       default ../app/.venv/bin/python
 *   VAULT_OUT              where the graph is built      default <tmp>/vault-graph-dev
 *   VAULT_SESSION_IDLE_MS  idle gap that ends a session  default 300000 (5 minutes)
 */

interface Resolved {
  vault: string;
  app: string;
  python: string;
  repo: string;
  out: string;
}

function resolvePaths(root: string): Resolved {
  const vault = process.env.VAULT_ROOT
    ? path.resolve(process.env.VAULT_ROOT)
    : path.resolve(root, '../research_vault');
  const app = process.env.VAULT_APP
    ? path.resolve(process.env.VAULT_APP)
    : path.resolve(vault, '../app');
  const python = process.env.VAULT_PYTHON
    ? path.resolve(process.env.VAULT_PYTHON)
    : path.resolve(app, '.venv/bin/python');
  // The editor needs the UNFILTERED graph -- you cannot edit the business layer through a
  // dataset that omits it -- and `vite build` copies all of public/ into dist/. So the
  // unfiltered build goes to a directory outside this checkout and is served from memory,
  // never written anywhere a deploy could pick it up. Asserted below, not merely intended.
  const out = process.env.VAULT_OUT
    ? path.resolve(process.env.VAULT_OUT)
    : path.join(os.tmpdir(), 'vault-graph-dev');
  return { vault, app, python, repo: path.dirname(vault), out };
}

function run(cmd: string, args: string[], opts: { cwd?: string; input?: string } = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      cmd,
      args,
      { cwd: opts.cwd, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err && typeof (err as { code?: number }).code === 'number'
          ? (err as { code?: number }).code!
          : err ? 1 : 0;
        resolve({ code, stdout, stderr });
      },
    );
    if (opts.input !== undefined) {
      child.stdin?.end(opts.input);
    }
  });
}

function json(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      // A note body is prose. Anything past a megabyte is a mistake or an attack.
      if (data.length > 1_000_000) reject(new Error('request body too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

/** Current branch of the repo holding the vault, or null outside a work tree. */
async function branchOf(repo: string): Promise<string | null> {
  const r = await run('git', ['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() : null;
}

async function headSha(repo: string): Promise<string | null> {
  const r = await run('git', ['-C', repo, 'rev-parse', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * Merge drivers are configured in .git/config, which the repository does not carry, so a
 * checkout that has not run the installer falls back to the line-based merge **silently**.
 * Surfacing it here is the only way the app can tell you that your next merge will mangle
 * frontmatter.
 */
async function mergeDriverInstalled(repo: string): Promise<boolean> {
  const r = await run('git', ['-C', repo, 'config', '--get', 'merge.vaultnote.driver']);
  return r.code === 0 && r.stdout.trim().length > 0;
}

// ------------------------------------------------------------------ sessions ----

/**
 * One commit per editing session.
 *
 * Autosave every five seconds means a commit per save would bury the history: a morning on
 * one note becomes forty commits saying "edit". So the first save of a session makes a
 * commit and every save after it amends that same commit. The working tree is therefore
 * committed at all times, while the history stays one entry per sitting.
 *
 * Amending rewrites a commit, so it is only ever done to a commit this session created and
 * that is still HEAD. Anything else -- the user committed by hand, switched branch, rebased,
 * or the server restarted -- ends the session and starts a new commit instead. That check is
 * the whole safety argument for using amend here, and it is why the sha is stored.
 */
interface CommitSession {
  id: string;
  branch: string;
  sha: string | null;
  /** relative path -> the change descriptions note_edit reported for it */
  files: Map<string, Set<string>>;
  startedAt: number;
  lastWriteAt: number;
  saves: number;
}

const IDLE_MS = Number(process.env.VAULT_SESSION_IDLE_MS || 300_000);

function sessionMessage(s: CommitSession): string {
  const files = [...s.files.keys()].sort();
  const real = (c: string) => c !== 'bump updated';
  const saves = `${s.saves} autosave${s.saves === 1 ? '' : 's'}`;

  if (files.length === 1) {
    const changes = [...(s.files.get(files[0]) ?? [])].filter(real);
    const name = path.basename(files[0], '.md');
    const subject = `vault: ${changes.join(', ') || 'edit'} in ${name}`;
    return `${subject.slice(0, 72)}\n\n${files[0]}\n\nEdited from the graph explorer over ${saves}.\n`;
  }

  const body = files
    .map((f) => `* ${f}: ${[...(s.files.get(f) ?? [])].filter(real).join(', ') || 'edit'}`)
    .join('\n');
  return `vault: edit ${files.length} notes\n\n${body}\n\nEdited from the graph explorer over ${saves}.\n`;
}

class Committer {
  private session: CommitSession | null = null;
  private readonly repo: string;

  constructor(repo: string) {
    this.repo = repo;
  }

  state() {
    const s = this.session;
    if (!s) return { active: false as const };
    return {
      active: true as const,
      id: s.id,
      branch: s.branch,
      sha: s.sha ? s.sha.slice(0, 7) : null,
      files: [...s.files.keys()].sort(),
      saves: s.saves,
      startedAt: s.startedAt,
      idleMs: IDLE_MS,
    };
  }

  close() {
    const had = this.session !== null;
    this.session = null;
    return had;
  }

  /**
   * Record one saved file and make sure the session's commit contains it.
   *
   * Returns what happened, for the UI: whether a commit exists, its sha, and whether this
   * save started a new one or grew the one before it.
   */
  async record(relPath: string, changes: string[]) {
    const branch = await branchOf(this.repo);
    if (branch === 'main' || branch === 'master') {
      return {
        committed: false,
        reason: `refusing to commit on ${branch}: a push of it publishes the vault`,
      };
    }
    if (!branch) return { committed: false, reason: 'not a git work tree' };

    const tracked = await run('git', ['-C', this.repo, 'ls-files', '--error-unmatch', '--', relPath]);
    if (tracked.code !== 0) {
      return { committed: false, reason: 'file is not tracked yet; add it in git first' };
    }

    const head = await headSha(this.repo);
    const now = Date.now();
    const prev = this.session;

    // Any of these means the commit we were growing is no longer ours to amend.
    const stale =
      !prev ||
      prev.branch !== branch ||
      now - prev.lastWriteAt > IDLE_MS ||
      (prev.sha !== null && prev.sha !== head);

    if (stale) {
      this.session = {
        id: new Date(now).toISOString().replace(/[:.]/g, '-'),
        branch,
        sha: null,
        files: new Map(),
        startedAt: now,
        lastWriteAt: now,
        saves: 0,
      };
    }
    const s = this.session!;

    const seen = s.files.get(relPath) ?? new Set<string>();
    for (const c of changes) seen.add(c);
    s.files.set(relPath, seen);
    s.lastWriteAt = now;
    s.saves += 1;

    const message = sessionMessage(s);
    const amending = s.sha !== null;
    const args = ['-C', this.repo, 'commit'];
    if (amending) args.push('--amend');
    // `-m` must come before `--`; after it, git reads it as another pathspec. And no `git add`
    // first: `--only` commits this path straight from the working tree, so the index is never
    // touched and a failed commit leaves nothing staged behind. With `--amend`, the pathspec
    // only needs the file that just changed -- everything already in the commit stays in it.
    args.push('--only', '-m', message, '--', relPath);

    const c = await run('git', args);
    if (c.code !== 0) {
      // A failed amend leaves the session pointing at a commit we may no longer own, so the
      // next save must start a fresh one rather than try again against an unknown HEAD.
      if (amending) this.session = null;
      return { committed: false, reason: c.stderr.trim() || c.stdout.trim() };
    }

    s.sha = await headSha(this.repo);
    return {
      committed: true,
      sha: s.sha ? s.sha.slice(0, 7) : undefined,
      subject: message.split('\n')[0],
      amended: amending,
      files: s.files.size,
      saves: s.saves,
    };
  }
}

// -------------------------------------------------------------------- graph ----

/**
 * The unfiltered graph, rebuilt in the background and handed out from memory.
 *
 * A full import is ~6 seconds (it was 101 until `body_mentions` stopped scanning the whole
 * lexicon against every note), which is too slow to sit inside a save but fast enough to
 * follow one. So a save schedules a rebuild, the rebuild bumps a version, and clients
 * watching /api/events refetch. At most one import runs at a time with at most one queued
 * behind it, so holding a key down cannot pile up subprocesses.
 */
class GraphBuilder {
  version = 0;
  lastError: string | null = null;
  lastMs = 0;
  private cache: string | null = null;
  private running: Promise<void> | null = null;
  private queued = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly paths: Resolved;
  private readonly sigmaRoot: string;
  private readonly onBuilt: () => void;

  constructor(paths: Resolved, sigmaRoot: string, onBuilt: () => void) {
    this.paths = paths;
    this.sigmaRoot = sigmaRoot;
    this.onBuilt = onBuilt;
  }

  /** Debounced, so a burst of autosaves produces one rebuild. */
  schedule(delayMs = 1200) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.build();
    }, delayMs);
  }

  build(): Promise<void> {
    if (this.running) {
      this.queued = true;
      return this.running;
    }
    this.running = this.importOnce().finally(() => {
      this.running = null;
      if (this.queued) {
        this.queued = false;
        void this.build();
      }
    });
    return this.running;
  }

  private async importOnce() {
    const started = Date.now();
    mkdirSync(this.paths.out, { recursive: true });

    const raw = path.join(this.paths.out, 'vault_graph.json');
    const layout = path.join(this.paths.out, 'layout.json');
    const graph = path.join(this.paths.out, 'graph.json');

    // The same three steps publish.sh runs, because the importer's own output is not what
    // the explorer reads: vault_graph.json carries no coordinates (every node would land at
    // the origin), and the file the map loads is assembled from it plus a layout.
    //
    // --include-private is the point of this route. The published graph is policy-filtered,
    // and you cannot edit the business layer through a dataset that omits it. It is only
    // safe because --out points outside the sigma checkout, which the plugin asserts at
    // startup, so nothing `vite build` copies into dist/ can ever hold it.
    //
    // --previous is our own last build when there is one: positions then stay put instead of
    // the map rearranging under the cursor after every save. publish.sh fetches the live
    // site for this; here the local published file is the fallback and nothing hits the
    // network.
    const previous = existsSync(graph)
      ? graph
      : path.join(this.sigmaRoot, 'public/data/graph.json');

    const steps: Array<[string, string[]]> = [
      [this.paths.python, [
        path.join(this.paths.app, 'vault_import.py'),
        '--input', this.paths.vault,
        '--outdir', this.paths.out,
      ]],
      // `--in`, not `--graph`: compute-layout takes --in, and an unrecognised flag is
      // ignored, so the wrong name silently lays out whatever is at its default path.
      ['node', [
        path.join(this.sigmaRoot, 'scripts/compute-layout.cjs'),
        '--in', raw,
        '--out', layout,
        ...(existsSync(previous) ? ['--previous', previous] : []),
      ]],
      [this.paths.python, [
        path.join(this.paths.app, 'export_static.py'),
        '--graph', raw,
        '--layout', layout,
        '--out', graph,
        '--policy-report', path.join(this.paths.out, 'publish_policy.json'),
        '--include-private',
      ]],
    ];

    for (const [cmd, args] of steps) {
      const r = await run(cmd, args);
      if (r.code !== 0) {
        this.lastMs = Date.now() - started;
        this.lastError =
          `${path.basename(args[0])}: ` +
          ((r.stderr || r.stdout).trim().split('\n').slice(-4).join('\n') || `exit ${r.code}`);
        return;
      }
    }

    this.lastMs = Date.now() - started;
    if (!existsSync(graph)) {
      this.lastError = 'the build produced no graph.json';
      return;
    }
    this.lastError = null;
    this.cache = readFileSync(graph, 'utf-8');
    this.version += 1;
    this.onBuilt();
  }

  /** The graph as JSON text, building it on the first ask. */
  async text(): Promise<string | null> {
    if (!this.cache) await this.build();
    return this.cache;
  }
}

export function vaultApi(): Plugin {
  let paths: Resolved;

  return {
    name: 'vault-api',
    apply: 'serve',

    configureServer(server: ViteDevServer) {
      paths = resolvePaths(server.config.root);
      const script = path.join(paths.app, 'note_edit.py');

      const ready =
        existsSync(paths.vault) && statSync(paths.vault).isDirectory() &&
        existsSync(script) && existsSync(paths.python);

      // The unfiltered graph must not be buildable into anything `vite build` would copy.
      if (!path.relative(server.config.root, paths.out).startsWith('..')) {
        throw new Error(
          `VAULT_OUT (${paths.out}) is inside the sigma checkout. The unfiltered graph ` +
          `contains notes the publish policy withholds, and vite build copies public/ into ` +
          `dist/. Point VAULT_OUT somewhere outside this directory.`,
        );
      }

      const clients = new Set<ServerResponse>();
      const notify = (event: string, data: unknown) => {
        const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const c of clients) {
          try { c.write(frame); } catch { clients.delete(c); }
        }
      };

      const committer = new Committer(paths.repo);
      const graph = new GraphBuilder(paths, server.config.root, () =>
        notify('graph', { version: graph.version, ms: graph.lastMs }),
      );

      server.config.logger.info(
        ready
          ? `  \x1b[32m➜\x1b[0m  \x1b[1mvault\x1b[0m:   ${paths.vault} \x1b[2m(editable, autosave)\x1b[0m`
          : `  \x1b[33m➜\x1b[0m  \x1b[1mvault\x1b[0m:   not found at ${paths.vault} \x1b[2m(read-only)\x1b[0m`,
      );

      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url || '/', 'http://localhost');
        if (!url.pathname.startsWith('/api/')) return next();

        try {
          if (url.pathname === '/api/health') {
            const branch = ready ? await branchOf(paths.repo) : null;
            return json(res, 200, {
              ok: true,
              editable: ready,
              vault: paths.vault,
              repo: paths.repo,
              branch,
              // Committing on the vault's publishing branch is refused: a later push of
              // `main` touching research_vault/ publishes it.
              protectedBranch: branch === 'main' || branch === 'master',
              mergeDriver: ready ? await mergeDriverInstalled(paths.repo) : false,
              graphVersion: graph.version,
              session: committer.state(),
            });
          }

          if (!ready) return json(res, 503, { ok: false, error: 'no vault configured' });

          // A long-lived stream, so a new graph reaches the client without it polling.
          if (url.pathname === '/api/events') {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Connection', 'keep-alive');
            res.flushHeaders?.();
            res.write(`event: hello\ndata: ${JSON.stringify({ graphVersion: graph.version })}\n\n`);
            clients.add(res);
            const keepalive = setInterval(() => {
              try { res.write(': ping\n\n'); } catch { /* client went away */ }
            }, 25_000);
            req.on('close', () => { clearInterval(keepalive); clients.delete(res); });
            return;
          }

          if (url.pathname === '/api/schema') {
            // Which fields are relations comes from vault_import's own REL_RULES, so the
            // editor's link pickers cannot drift from what the importer turns into edges.
            const r = await run(paths.python, [script, 'schema', '--vault', paths.vault]);
            return json(res, r.code === 0 ? 200 : 500, JSON.parse(r.stdout || '{"ok":false}'));
          }

          if (url.pathname === '/api/graph/full') {
            const text = await graph.text();
            if (!text) {
              return json(res, 500, { ok: false, error: graph.lastError || 'no graph built' });
            }
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('X-Graph-Version', String(graph.version));
            return res.end(text);
          }

          if (url.pathname === '/api/rebuild' && req.method === 'POST') {
            void graph.build();
            return json(res, 202, { ok: true, version: graph.version, building: true });
          }

          if (url.pathname === '/api/session' && req.method === 'GET') {
            return json(res, 200, { ok: true, session: committer.state() });
          }

          // Ends the session, so the next save starts a new commit instead of growing this one.
          if (url.pathname === '/api/session' && req.method === 'DELETE') {
            const had = committer.close();
            notify('session', committer.state());
            return json(res, 200, { ok: true, closed: had });
          }

          if (url.pathname === '/api/note' && req.method === 'GET') {
            const rel = url.searchParams.get('path') || '';
            const r = await run(paths.python, [script, 'read', '--vault', paths.vault, '--path', rel]);
            return json(res, r.code === 0 ? 200 : 400, JSON.parse(r.stdout || '{"ok":false,"error":"no output"}'));
          }

          if (url.pathname === '/api/note' && req.method === 'PATCH') {
            const payload = JSON.parse((await readBody(req)) || '{}');
            const rel: string = payload.path || '';
            const ops: unknown[] = payload.ops || [];
            if (!rel || !Array.isArray(ops) || ops.length === 0) {
              return json(res, 400, { ok: false, error: 'need a path and at least one operation' });
            }
            const r = await run(
              paths.python,
              [script, 'apply', '--vault', paths.vault, '--path', rel],
              { input: JSON.stringify(ops) },
            );
            const out = JSON.parse(r.stdout || '{"ok":false,"error":"no output"}');
            if (!out.ok) return json(res, 400, out);

            if (out.changed && payload.commit !== false) {
              out.commit = await committer.record(path.join('research_vault', rel), out.changes);
              out.session = committer.state();
              notify('session', committer.state());
              // Not awaited: a save returns as soon as the note is on disk and committed.
              graph.schedule();
            }
            return json(res, 200, out);
          }

          return json(res, 404, { ok: false, error: `no route ${url.pathname}` });
        } catch (e) {
          return json(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      });
    },
  };
}
