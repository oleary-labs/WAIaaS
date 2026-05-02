import { useEffect } from 'preact/hooks';
import { signal } from '@preact/signals';
import { login, loginWithOAuth } from './store';
import { startGoogleOAuth, handleOAuthCallback, decodeIdToken } from './oauth';
import { API } from '../api/endpoints';
import { isDesktop, getDesktopRecoveryKey } from '../utils/platform';

/** Google Client ID — injected at build time or read from daemon config */
const GOOGLE_CLIENT_ID = (globalThis as Record<string, unknown>).__WAIAAS_GOOGLE_CLIENT_ID__ as string | undefined;

const password = signal('');
const error = signal<string | null>(null);
const loading = signal(false);

/** True while Desktop recovery.key auto-login is in progress */
const desktopAutoLogin = signal(false);

const styles = {
  wrapper: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '100vh',
    background: 'var(--color-bg-secondary)',
  },
  card: {
    background: 'var(--color-bg)',
    border: '1px solid var(--color-border)',
    borderRadius: 'var(--radius-lg)',
    padding: 'var(--space-8)',
    width: '100%',
    maxWidth: '360px',
    boxShadow: 'var(--shadow-md)',
  },
  title: {
    fontSize: 'var(--font-size-2xl)',
    fontWeight: 'var(--font-weight-bold)',
    textAlign: 'center' as const,
    marginBottom: 'var(--space-1)',
  },
  subtitle: {
    fontSize: 'var(--font-size-sm)',
    color: 'var(--color-text-secondary)',
    textAlign: 'center' as const,
    marginBottom: 'var(--space-6)',
  },
  input: {
    width: '100%',
    padding: 'var(--space-2) var(--space-3)',
    border: '1px solid var(--color-border)',
    borderRadius: 'var(--radius-md)',
    fontSize: 'var(--font-size-base)',
    outline: 'none',
  },
  button: {
    width: '100%',
    padding: 'var(--space-2) var(--space-4)',
    background: 'var(--color-primary)',
    color: '#0c0c0c',
    border: 'none',
    borderRadius: 'var(--radius-md)',
    fontSize: 'var(--font-size-base)',
    fontWeight: 'var(--font-weight-medium)',
    marginTop: 'var(--space-4)',
  },
  buttonDisabled: {
    opacity: 0.6,
    cursor: 'not-allowed',
  },
  error: {
    color: 'var(--color-danger)',
    fontSize: 'var(--font-size-sm)',
    textAlign: 'center' as const,
    marginTop: 'var(--space-3)',
  },
} as const;

const handleSubmit = async (e: Event) => {
  e.preventDefault();
  if (!password.value.trim()) return;
  loading.value = true;
  error.value = null;
  try {
    const res = await fetch(API.ADMIN_STATUS, {
      headers: { 'X-Master-Password': password.value },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401) {
      error.value = 'Invalid master password';
      return;
    }
    if (!res.ok) {
      error.value = 'Cannot connect to daemon';
      return;
    }
    const data = await res.json();
    login(password.value, data.adminTimeout);
  } catch {
    error.value = 'Cannot connect to daemon';
  } finally {
    loading.value = false;
  }
};

const oauthLoading = signal(false);
const oauthStatus = signal('');

const handleGoogleSignIn = async () => {
  if (!GOOGLE_CLIENT_ID) {
    error.value = 'Google OAuth not configured';
    return;
  }
  oauthLoading.value = true;
  try {
    await startGoogleOAuth({ clientId: GOOGLE_CLIENT_ID });
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'OAuth failed';
    oauthLoading.value = false;
  }
};

export function Login() {
  // Handle OAuth callback if we're on the callback path
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.has('code') && params.has('state')) {
      oauthLoading.value = true;
      oauthStatus.value = 'Exchanging authorization code...';
      error.value = null;
      (async () => {
        try {
          oauthStatus.value = 'Generating zero-knowledge proof...';
          const jwt = await handleOAuthCallback('/v1/auth/token');
          oauthStatus.value = 'Authenticated with Signet';
          const claims = decodeIdToken(jwt);
          loginWithOAuth(jwt, claims);
        } catch (e) {
          error.value = e instanceof Error ? e.message : 'OAuth callback failed';
        } finally {
          oauthLoading.value = false;
          // Clean the URL
          window.history.replaceState({}, '', window.location.pathname);
        }
      })();
    }
  }, []);

  // Issue 498: Desktop recovery.key re-authentication on session timeout.
  useEffect(() => {
    if (!isDesktop()) return;

    desktopAutoLogin.value = true;
    (async () => {
      try {
        const recoveryKey = await getDesktopRecoveryKey();
        if (!recoveryKey) return;

        const res = await fetch(API.ADMIN_STATUS, {
          headers: { 'X-Master-Password': recoveryKey },
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          const data = await res.json().catch(() => ({})) as {
            adminTimeout?: number;
          };
          login(recoveryKey, data.adminTimeout);
          return;
        }
      } catch {
        // Daemon unreachable — show password form
      } finally {
        desktopAutoLogin.value = false;
      }
    })();
  }, []);

  if (desktopAutoLogin.value || oauthLoading.value) {
    return (
      <div style={styles.wrapper}>
        <div style={styles.card}>
          <h1 style={styles.title}>WAIaaS Admin</h1>
          <div style={{ textAlign: 'center' as const }}>
            <div style={{
              display: 'inline-block',
              width: '24px',
              height: '24px',
              border: '3px solid var(--color-border)',
              borderTopColor: 'var(--color-primary)',
              borderRadius: '50%',
              animation: 'spin 0.8s linear infinite',
              marginBottom: 'var(--space-3)',
            }} />
            <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>
          </div>
          <p style={{
            ...styles.subtitle,
            ...(oauthLoading.value ? { color: '#f59e0b', fontWeight: 'var(--font-weight-medium)' } : {}),
          }}>
            {oauthLoading.value
              ? (oauthStatus.value || 'Completing sign in...')
              : 'Reconnecting...'}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div style={styles.wrapper}>
      <form style={styles.card} onSubmit={handleSubmit}>
        <h1 style={styles.title}>WAIaaS Admin</h1>
        <p style={styles.subtitle}>Sign in to continue</p>

        {/* Google OAuth sign-in */}
        {GOOGLE_CLIENT_ID && (
          <>
            <button
              type="button"
              onClick={handleGoogleSignIn}
              style={{
                ...styles.button,
                background: '#fff',
                color: '#333',
                border: '1px solid var(--color-border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                marginTop: '0',
              }}
            >
              <svg width="18" height="18" viewBox="0 0 18 18">
                <path fill="#4285F4" d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.259h2.908c1.702-1.567 2.684-3.875 2.684-6.615Z"/>
                <path fill="#34A853" d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18Z"/>
                <path fill="#FBBC05" d="M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.997 8.997 0 0 0 0 9c0 1.452.348 2.827.957 4.042l3.007-2.332Z"/>
                <path fill="#EA4335" d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58Z"/>
              </svg>
              Sign in with Google
            </button>

            <div style={{
              display: 'flex',
              alignItems: 'center',
              margin: 'var(--space-4) 0',
              gap: 'var(--space-3)',
            }}>
              <div style={{ flex: 1, height: '1px', background: 'var(--color-border)' }} />
              <span style={{ fontSize: 'var(--font-size-sm)', color: 'var(--color-text-secondary)' }}>or</span>
              <div style={{ flex: 1, height: '1px', background: 'var(--color-border)' }} />
            </div>
          </>
        )}

        {/* Legacy master password sign-in */}
        <input
          type="password"
          placeholder="Master password"
          autoFocus={!GOOGLE_CLIENT_ID}
          value={password.value}
          onInput={(e) => { password.value = (e.target as HTMLInputElement).value; }}
          style={styles.input}
        />
        <button
          type="submit"
          disabled={loading.value}
          style={{
            ...styles.button,
            ...(loading.value ? styles.buttonDisabled : {}),
          }}
        >
          {loading.value ? 'Signing in...' : 'Sign in with password'}
        </button>
        {error.value && <p style={styles.error}>{error.value}</p>}
      </form>
    </div>
  );
}
