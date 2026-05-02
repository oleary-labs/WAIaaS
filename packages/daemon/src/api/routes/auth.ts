/**
 * OAuth auth routes for the Signet multi-tenant POC.
 *
 * Provides Google OAuth PKCE login flow:
 *   GET  /v1/auth/login    — redirects to Google's authorize endpoint
 *   GET  /v1/auth/callback — handles the OAuth callback, exchanges code for tokens
 *   POST /v1/auth/token    — server-side token exchange (keeps client_secret off the browser)
 *   POST /v1/auth/logout   — clears the session
 *   GET  /v1/auth/session  — returns current session info
 *
 * The token exchange endpoint mirrors signet-ui's /api/auth/token pattern.
 * The callback endpoint is for server-side flow; the token endpoint is for
 * the PKCE client-side flow where the admin UI handles the redirect.
 *
 * After successful auth, the user's Google id_token claims (iss, sub, email, name)
 * become their tenant identity. The sub claim is the stable user identifier.
 */

import { Hono } from 'hono';
import { WAIaaSError } from '@waiaas/core';
import type { SignetSessionStore } from '../../infrastructure/signer/signet-session-store.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OAuthConfig {
  googleClientId: string;
  googleClientSecret: string;
  redirectUri: string;
}

export interface AuthRouteDeps {
  oauth: OAuthConfig;
  /** If present, Signet session is created immediately after token exchange. */
  signetSessionStore?: SignetSessionStore;
}

interface GoogleTokenResponse {
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
  error?: string;
  error_description?: string;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function authRoutes(deps: AuthRouteDeps) {
  const app = new Hono();

  /**
   * POST /v1/auth/token — Server-side token exchange.
   *
   * The admin UI sends { code, code_verifier, redirect_uri } after the
   * Google OAuth redirect. We add the client_secret and exchange with Google.
   * This keeps the secret out of the browser.
   */
  app.post('/token', async (c) => {
    const body = await c.req.json<{
      code: string;
      code_verifier: string;
      redirect_uri: string;
    }>();

    if (!body.code || !body.code_verifier || !body.redirect_uri) {
      throw new WAIaaSError('VALIDATION_FAILED', {
        message: 'Missing required fields: code, code_verifier, redirect_uri',
      });
    }

    const params = new URLSearchParams({
      client_id: deps.oauth.googleClientId,
      client_secret: deps.oauth.googleClientSecret,
      code: body.code,
      code_verifier: body.code_verifier,
      grant_type: 'authorization_code',
      redirect_uri: body.redirect_uri,
    });

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });

    const tokens = (await res.json()) as GoogleTokenResponse;

    if (tokens.error) {
      throw new WAIaaSError('INVALID_TOKEN', {
        message: `Token exchange failed: ${tokens.error} — ${tokens.error_description ?? ''}`,
      });
    }

    // Immediately authenticate with Signet nodes (ZK proof of JWT).
    // This runs in the background — don't block the token response.
    // The session will be ready by the time the user tries to create a wallet.
    let signetReady = false;
    if (deps.signetSessionStore && tokens.id_token) {
      try {
        await deps.signetSessionStore.authenticate(tokens.id_token);
        signetReady = true;
      } catch (err) {
        // Log but don't fail the login — Signet auth can be retried later.
        console.error('[auth] Signet session creation failed:', (err as Error).message);
      }
    }

    return c.json({
      id_token: tokens.id_token,
      access_token: tokens.access_token,
      signet_ready: signetReady,
    });
  });

  /**
   * GET /v1/auth/session — Returns the current user's identity from the id_token.
   *
   * Expects Authorization: Bearer <id_token> header.
   * Decodes (but does not cryptographically verify — POC simplification) the
   * Google id_token and returns the claims. Production would verify the JWT
   * signature against Google's JWKS.
   */
  app.get('/session', async (c) => {
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      throw new WAIaaSError('INVALID_TOKEN', {
        message: 'Missing Authorization: Bearer <id_token> header',
      });
    }

    const idToken = authHeader.slice(7);
    const claims = decodeJwtPayload(idToken);

    if (!claims.sub || !claims.iss) {
      throw new WAIaaSError('INVALID_TOKEN', {
        message: 'Invalid id_token: missing sub or iss claim',
      });
    }

    return c.json({
      sub: claims.sub,
      iss: claims.iss,
      email: claims.email,
      name: claims.name,
      picture: claims.picture,
      // The tenant key ID in Signet is derived from iss:sub
      signetKeyId: `${claims.iss}:${claims.sub}`,
    });
  });

  return app;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Decode a JWT payload without signature verification.
 * POC only — production should verify against Google's JWKS.
 */
function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split('.');
  if (parts.length !== 3) {
    throw new WAIaaSError('INVALID_TOKEN', { message: 'Malformed JWT' });
  }
  const payload = parts[1]!;
  const decoded = Buffer.from(payload, 'base64url').toString('utf-8');
  return JSON.parse(decoded) as Record<string, unknown>;
}
