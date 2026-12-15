// Compact sign-in control, the last item in FilterBar's row: it sits in the row's
// flow rather than floating over it, so the type pills wrap before reaching it and
// the settings cog keeps the room the row reserves for it. Matches the app's dark panel style (dark background,
// thin border, accent blue like the login card).
import { useAuth } from './useAuth';

const styles = {
  bar: {
    marginLeft: 'auto',
    flexShrink: 0,
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '4px 8px',
    background: 'rgba(18, 25, 38, 0.9)',
    border: '1px solid #243149',
    borderRadius: 8,
    fontSize: 12,
    color: '#e9eef6',
    fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  } as const,
  signInBtn: {
    font: 'inherit',
    fontWeight: 600,
    color: '#0b0f15',
    background: '#4fc3f7',
    border: 0,
    borderRadius: 6,
    padding: '5px 10px',
    cursor: 'pointer',
  } as const,
  signOutBtn: {
    font: 'inherit',
    color: '#9aa7b8',
    background: 'transparent',
    border: '1px solid #444',
    borderRadius: 6,
    padding: '4px 8px',
    cursor: 'pointer',
  } as const,
  email: {
    color: '#9aa7b8',
    maxWidth: 220,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  } as const,
};

export function AuthBar() {
  const { whoami, loading, signInWithGoogle, signOut } = useAuth();

  if (loading) return null;

  return (
    <div style={styles.bar}>
      {whoami ? (
        <>
          <span style={styles.email} title={whoami.email ?? undefined}>
            {whoami.name || whoami.email}
          </span>
          <button style={styles.signOutBtn} onClick={() => void signOut()}>
            Sign out
          </button>
        </>
      ) : (
        <button style={styles.signInBtn} onClick={() => void signInWithGoogle()}>
          Sign in with Google
        </button>
      )}
    </div>
  );
}
