/**
 * Daemon-side Signet session store.
 *
 * Holds authenticated Signet sessions keyed by OAuth sub.
 * Sessions are created at login time (right after OAuth callback)
 * so that subsequent keygen/sign operations are fast.
 */

import type { SignetConfig, SignetSession } from './signet-client.js';
import { createSignetSession } from './signet-client.js';

export class SignetSessionStore {
  private readonly config: SignetConfig;
  private readonly sessions = new Map<string, SignetSession>();

  constructor(config: SignetConfig) {
    this.config = config;
  }

  /**
   * Create and cache a Signet session from a Google id_token.
   * Call this right after OAuth login.
   *
   * Flow: generate session keypair → ZK prove via bundler → auth with nodes.
   */
  async authenticate(idToken: string): Promise<SignetSession> {
    console.log(`[signet] Authenticating session (ZK prove → node auth)...`);
    const session = await createSignetSession(this.config, idToken);
    console.log(`[signet] Session created for sub=${session.claims.sub}`);
    this.sessions.set(session.claims.sub, session);
    return session;
  }

  /**
   * Get a cached session for the given id_token.
   * If expired or missing, re-authenticates automatically.
   */
  async getSession(idToken: string): Promise<SignetSession> {
    // Decode sub from token
    const parts = idToken.split('.');
    if (parts.length !== 3) throw new Error('Invalid id_token');
    const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()) as {
      sub: string;
    };

    const cached = this.sessions.get(claims.sub);
    if (cached) {
      // Check if session is still likely valid (4-min window)
      const age = Date.now() - cached.createdAt;
      if (age < 4 * 60 * 1000) {
        return cached;
      }
      this.sessions.delete(claims.sub);
    }

    // Re-authenticate
    return this.authenticate(idToken);
  }

  /** Remove a session (e.g. on logout). */
  remove(sub: string): void {
    this.sessions.delete(sub);
  }
}
