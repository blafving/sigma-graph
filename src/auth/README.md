# sigma client sign-in

Google sign-in for the research-graph explorer, speaking to the auth gate in
`gate/` (repo root, branch `auth-gate`; see `gate/README.md` for the server).

## How it works

- `firebase.ts` loads the project config from `/__/firebase/init.json` (served by
  Firebase Hosting in production, by `gate/dev.js` locally). If that fetch fails
  and `VITE_FIREBASE_API_KEY` / `VITE_FIREBASE_PROJECT_ID` are unset, auth is
  skipped entirely — the app runs signed-out with no errors.
- `config.authDomain` is forced to `location.host`: the redirect handler must be
  served on the site's own hostname (same reasoning as `gate/login.html`).
- Persistence is session-only; if the config carries `authEmulator` (the gate's
  `dev.js` does) the Auth emulator is used.
- The browser Firebase sign-in is a stepping stone, not the session:
  `useAuth.exchangeSession()` calls `user.getIdToken()`, POSTs `{idToken}` to
  `/_gate/session`, and signs the browser out. The gate answers 204 and sets the
  httpOnly `__session` cookie. Identity then comes from `GET /_gate/whoami`.
- The redirect back to this page is picked up by `getRedirectResult()` on mount;
  the exchange runs there before the first `whoami()`.
- All gate calls tolerate the gate being absent: failures resolve to
  "signed out" and never throw into React.

## Local dev with the emulator

1. Start the gate dev server (from the repo root, `gate/`):

   ```sh
   cd gate && npm run dev     # Auth emulator + dev.js on http://localhost:8422
   ```

2. Either open `http://localhost:8422/login` (the gate's own sign-in page) and
   browse the site from there, or run the vite dev server behind the gate's
   origin. The client here expects `/_gate/*` and `/__/firebase/init.json` to be
   reachable from its own origin — with plain `npm run dev` (port 7373) they are
   not, so the bar stays hidden/signed-out unless you proxy them. The quickest
   proxy is a one-line vite server proxy entry, or just test through the gate's
   `/login` flow, which performs the same exchange on its own page.
3. Sign in through the emulator's fake Google account picker; the default
   allowlisted address is `brandon@lafving.com` (`ALLOWED_EMAILS` overrides).

Note: a session cookie from the gate is only minted when the sign-in is under
5 minutes old (`gate/app.js` RECENT_SIGN_IN_S), so a stale redirect result is
rejected with 401 and the UI stays signed-out — by design.

## Production

- Needs the Firebase Hosting rewrites documented in `gate/README.md`
  (`/_gate/**` and `/api/**` to the Cloud Run `graph-write-gate` service), so
  the cookie is set on the site's own origin.
- With Hosting's init.json present, `firebase.ts` needs no configuration.
