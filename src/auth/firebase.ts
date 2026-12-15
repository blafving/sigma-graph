// Firebase Auth bootstrap for the graph site, mirroring gate/login.html:
// the project config comes from Firebase Hosting's /__/firebase/init.json,
// authDomain is pinned to our own host (the redirect handler must be served
// on the site's own hostname), and the Auth emulator is used when the config
// advertises one (gate/dev.js does).
import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, type Auth } from 'firebase/auth';

interface FirebaseInitConfig {
  apiKey: string;
  projectId: string;
  authDomain?: string;
  authEmulator?: string;
  [key: string]: unknown;
}

let auth: Auth | null = null;
let initAttempted = false;

async function fetchConfig(): Promise<FirebaseInitConfig | null> {
  try {
    const res = await fetch('/__/firebase/init.json');
    if (res.ok) return (await res.json()) as FirebaseInitConfig;
  } catch {
    // not served by Hosting (local vite dev): fall through to env vars
  }
  const apiKey = import.meta.env.VITE_FIREBASE_API_KEY as string | undefined;
  const projectId = import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined;
  if (apiKey && projectId) {
    return {
      apiKey,
      projectId,
      authEmulator: import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_HOST as string | undefined,
    };
  }
  return null;
}

// Resolves to the Auth instance, or null when no config is available (plain
// local dev with no gate). Never throws: callers treat null as "signed out".
export async function getFirebaseAuth(): Promise<Auth | null> {
  if (auth) return auth;
  if (initAttempted) return null;
  initAttempted = true;
  try {
    const config = await fetchConfig();
    if (!config) return null;
    // The redirect flow requires the handler on our own hostname, not the
    // project's default firebaseapp.com auth domain.
    config.authDomain = location.host;
    const app = getApps().length ? getApp() : initializeApp(config);
    auth = getAuth(app);
    if (config.authEmulator) connectAuthEmulator(auth, config.authEmulator, { disableWarnings: true });
    return auth;
  } catch {
    auth = null;
    return null;
  }
}
