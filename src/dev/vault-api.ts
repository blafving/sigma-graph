import type { Plugin, ViteDevServer } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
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
 * Configure with (all optional, sensible defaults relative to the sigma checkout):
 *   VAULT_ROOT    the vault to edit            default ../research_vault
 *   VAULT_APP     where note_edit.py lives     default ../app
 *   VAULT_PYTHON  interpreter with PyYAML      default ../app/.venv/bin/python
 */

interface Resolved {
  vault: string;
  app: string;
  python: string;
  repo: string;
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
  // The vault's repository, which is what git commands run against.
  return { vault, app, python, repo: path.dirname(vault) };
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

      server.config.logger.info(
        ready
          ? `  \x1b[32m➜\x1b[0m  \x1b[1mvault\x1b[0m:   ${paths.vault} \x1b[2m(editable)\x1b[0m`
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
            });
          }

          if (!ready) return json(res, 503, { ok: false, error: 'no vault configured' });

          if (url.pathname === '/api/schema') {
            // Which fields are relations comes from vault_import's own REL_RULES, so the
            // editor's link pickers cannot drift from what the importer turns into edges.
            const r = await run(paths.python, [script, 'schema', '--vault', paths.vault]);
            return json(res, r.code === 0 ? 200 : 500, JSON.parse(r.stdout || '{"ok":false}'));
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
              out.commit = await commitOne(paths.repo, path.join('research_vault', rel), out.changes);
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

/**
 * Commit exactly one file.
 *
 * `--only <path>` is load-bearing rather than tidy: the checkout this runs against can be
 * carrying unrelated uncommitted work (the main one here has over a hundred such paths), and
 * a plain `commit -a` would sweep all of it into a commit the user never asked for.
 *
 * Never pushes, and refuses on the publishing branch.
 */
async function commitOne(repo: string, relPath: string, changes: string[]) {
  const branch = await branchOf(repo);
  if (branch === 'main' || branch === 'master') {
    return { committed: false, reason: `refusing to commit on ${branch}: a push of it publishes the vault` };
  }
  const tracked = await run('git', ['-C', repo, 'ls-files', '--error-unmatch', '--', relPath]);
  if (tracked.code !== 0) {
    return { committed: false, reason: 'file is not tracked yet; add it in git first' };
  }
  const subject = `vault: ${changes.filter((c) => c !== 'bump updated').join(', ') || 'edit'}`;
  const message = `${subject}\n\nEdited from the graph explorer.\n`;
  // `-m` must come before `--`; after it, git reads it as another pathspec. And no `git add`
  // first: `--only` commits this path straight from the working tree, so the index is never
  // touched and a failed commit leaves nothing staged behind.
  const c = await run('git', ['-C', repo, 'commit', '--only', '-m', message, '--', relPath]);
  if (c.code !== 0) return { committed: false, reason: c.stderr.trim() || c.stdout.trim() };
  const sha = await run('git', ['-C', repo, 'rev-parse', '--short', 'HEAD']);
  return { committed: true, sha: sha.stdout.trim(), subject };
}
