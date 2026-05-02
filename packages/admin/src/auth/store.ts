import { signal, computed } from '@preact/signals';
import type { IdTokenClaims } from './oauth';

// ---------------------------------------------------------------------------
// Auth mode: 'password' (legacy) or 'oauth' (Signet POC)
// ---------------------------------------------------------------------------

export type AuthMode = 'password' | 'oauth';

/** Stores the plaintext master password for X-Master-Password header injection */
export const masterPassword = signal<string | null>(null);

/** Stores the Google id_token JWT for OAuth mode */
export const idToken = signal<string | null>(null);

/** Decoded claims from the id_token */
export const oauthUser = signal<IdTokenClaims | null>(null);

/** Current auth mode */
export const authMode = signal<AuthMode>('password');

/** Derived boolean indicating whether the user is authenticated */
export const isAuthenticated = computed(
  () => masterPassword.value !== null || idToken.value !== null,
);

/** Inactivity timeout in seconds, updated from server on login success */
export const adminTimeout = signal<number>(900);

/** When true, renders shutdown overlay with highest priority */
export const daemonShutdown = signal<boolean>(false);

let inactivityTimer: ReturnType<typeof setTimeout> | null = null;

const activityHandler = () => {
  resetInactivityTimer();
};

function startInactivityTracking(): void {
  document.addEventListener('mousemove', activityHandler, { passive: true });
  document.addEventListener('keydown', activityHandler, { passive: true });
  document.addEventListener('click', activityHandler, { passive: true });
  resetInactivityTimer();
}

function stopInactivityTracking(): void {
  document.removeEventListener('mousemove', activityHandler);
  document.removeEventListener('keydown', activityHandler);
  document.removeEventListener('click', activityHandler);
  if (inactivityTimer !== null) {
    clearTimeout(inactivityTimer);
    inactivityTimer = null;
  }
}

/** Reset the inactivity timer. Called on every successful API request and user activity. */
export function resetInactivityTimer(): void {
  if (inactivityTimer !== null) {
    clearTimeout(inactivityTimer);
  }
  inactivityTimer = setTimeout(() => {
    logout();
  }, adminTimeout.value * 1000);
}

/** Authenticate with the given password. Optionally set server-provided timeout. */
export function login(password: string, serverTimeout?: number): void {
  authMode.value = 'password';
  masterPassword.value = password;
  if (serverTimeout !== undefined) {
    adminTimeout.value = serverTimeout;
  }
  startInactivityTracking();
  location.hash = '#/dashboard';
}

/** Authenticate via Google OAuth id_token. */
export function loginWithOAuth(jwt: string, claims: IdTokenClaims): void {
  authMode.value = 'oauth';
  idToken.value = jwt;
  oauthUser.value = claims;
  sessionStorage.setItem('waiaas_id_token', jwt);
  startInactivityTracking();
  location.hash = '#/dashboard';
}

/** Clear authentication state and redirect to login. */
export function logout(): void {
  masterPassword.value = null;
  idToken.value = null;
  oauthUser.value = null;
  sessionStorage.removeItem('waiaas_id_token');
  stopInactivityTracking();
  location.hash = '#/login';
}

/**
 * Restore OAuth session from sessionStorage on page reload.
 * Call this from app startup.
 */
export function restoreOAuthSession(): void {
  const stored = sessionStorage.getItem('waiaas_id_token');
  if (!stored) return;

  try {
    const payload = stored.split('.')[1]!;
    const decoded = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const claims = JSON.parse(decoded) as IdTokenClaims;

    // Check expiry
    if (claims.exp && claims.exp * 1000 < Date.now()) {
      sessionStorage.removeItem('waiaas_id_token');
      return;
    }

    authMode.value = 'oauth';
    idToken.value = stored;
    oauthUser.value = claims;
    startInactivityTracking();
  } catch {
    sessionStorage.removeItem('waiaas_id_token');
  }
}
