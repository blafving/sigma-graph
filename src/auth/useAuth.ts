// React hook over Firebase Auth + the gate's session-cookie lifecycle.
//
// The browser's Firebase sign-in is only ever a stepping stone: we take its ID
// token, POST it to /_gate/session, and the gate sets the __session cookie.
// The browser sign-in is dropped immediately after (same as gate/login.html),
// so the gate cookie — not Firebase persistence — decides who is signed in.
//
// Every network path tolerates the gate being absent (local dev without the
// emulator): failures resolve to "signed out", never throw into React.
import { useCallback, useEffect, useState } from 'react';
import {
  GoogleAuthProvider,
  onAuthStateChanged,
  setPersistence,
  signInWithRedirect,
  signOut as fbSignOut,
  getRedirectResult,
  type Auth,
  browserSessionPersistence,
} from 'firebase/auth';
import { getFirebaseAuth } from './firebase';
import { AUTH_CHANGED_EVENT } from '../hooks/useVaultStatus';

export interface Whoami {
  email: string | null;
  name: string | null;
  picture: string | null;
}

export interface AuthState {
  // The gate's view of who we are; null means signed out (or gate absent).
  whoami: Whoami | null;
  loading: boolean;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
  // Trade the browser Firebase sign-in for the gate session cookie.
  exchangeSession: () => Promise<boolean>;
  // GET /_gate/whoami; null when signed out or the gate is unreachable.
  whoamiFetch: () => Promise<Whoami | null>;
}

async function fetchWhoami(): Promise<Whoami | null> {
  try {
    const res = await fetch('/_gate/whoami');
    if (!res.ok) return null;
    return (await res.json()) as Whoami;
  } catch {
    return null;
  }
}

export function useAuth(): AuthState {
  const [authRef, setAuthRef] = useState<Auth | null>(null);
  const [whoami, setWhoami] = useState<Whoami | null>(null);
  const [loading, setLoading] = useState(true);

  const exchangeSession = useCallback(async (): Promise<boolean> => {
    if (!authRef) return false;
    try {
      const current = authRef.currentUser;
      if (!current) return false;
      const idToken = await current.getIdToken();
      // Drop the browser sign-in first: the gate cookie is the session.
      await fbSignOut(authRef);
      const res = await fetch('/_gate/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }, [authRef]);

  const whoamiFetch = useCallback(async (): Promise<Whoami | null> => {
    const me = await fetchWhoami();
    setWhoami(me);
    // Whatever asks "may I edit?" re-asks: a session that appears or lapses changes the answer.
    window.dispatchEvent(new Event(AUTH_CHANGED_EVENT));
    return me;
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const auth = await getFirebaseAuth();
      if (cancelled) return;
      if (!auth) {
        setLoading(false);
        return;
      }
      await setPersistence(auth, browserSessionPersistence).catch(() => {});
      setAuthRef(auth);
      // The Google redirect completes back here; finish the exchange, then
      // refresh the gate's view of us either way (a cookie from a previous
      // visit may still be valid without a browser sign-in at all).
      try {
        const result = await getRedirectResult(auth);
        if (result && !cancelled) {
          const idToken = await result.user.getIdToken();
          await fbSignOut(auth).catch(() => {});
          await fetch('/_gate/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idToken }),
          }).catch(() => {});
        }
      } catch {
        // redirect failed (stale, cancelled, wrong account) — stay signed out
      }
      if (cancelled) return;
      await whoamiFetch();
      if (!cancelled) setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [whoamiFetch]);

  useEffect(() => {
    if (!authRef) return;
    return onAuthStateChanged(authRef, (u) => {
      if (u) {
        // A persisted Firebase sign-in appeared (SESSION persistence survives
        // reloads): try to renew the gate cookie from it.
        void exchangeSession().then((ok) => {
          if (!ok) void whoamiFetch();
        });
      }
    });
  }, [authRef, exchangeSession, whoamiFetch]);

  const signInWithGoogle = useCallback(async () => {
    const auth = authRef ?? (await getFirebaseAuth());
    if (!auth) return;
    setAuthRef(auth);
    await setPersistence(auth, browserSessionPersistence).catch(() => {});
    await signInWithRedirect(auth, new GoogleAuthProvider());
  }, [authRef]);

  const signOut = useCallback(async () => {
    try {
      if (authRef) await fbSignOut(authRef);
    } catch {
      // nothing signed in on the browser side; still clear the gate cookie
    }
    try {
      await fetch('/_gate/logout');
    } catch {
      // gate absent
    }
    setWhoami(null);
    window.dispatchEvent(new Event(AUTH_CHANGED_EVENT));
  }, [authRef]);

  return { whoami, loading, signInWithGoogle, signOut, exchangeSession, whoamiFetch: whoamiFetch };
}
