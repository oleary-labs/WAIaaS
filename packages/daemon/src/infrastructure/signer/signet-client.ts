/**
 * Signet protocol client for WAIaaS daemon.
 *
 * Handles the server-side Signet auth + keygen + sign flow:
 *   1. Generate ephemeral secp256k1 session keypair
 *   2. Get ZK proof of Google JWT via bundler's /v1/prove
 *   3. Register session with Signet nodes via /v1/auth
 *   4. Sign keygen/sign requests with session key
 *
 * Adapted from signet-ui's signet-sdk (browser-side) for server-side use.
 */

import { randomBytes, createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SignetConfig {
  /** Bootstrap group contract address (0x...) */
  groupId: string;
  /** Signet node API URLs */
  nodeUrls: string[];
  /** Bundler URL for server-side ZK proving */
  bundlerUrl: string;
}

export interface SignetSession {
  /** Session private key (32 bytes) */
  privateKey: Uint8Array;
  /** Compressed public key hex (33 bytes, no 0x prefix) */
  publicKeyHex: string;
  /** User's OAuth claims */
  claims: { iss: string; sub: string; exp: number; aud: string; azp: string };
  /** When this session was created */
  createdAt: number;
}

export interface KeygenResult {
  keyId: string;
  ethereumAddress: string;
  groupPublicKey: string;
  alreadyExisted: boolean;
}

export interface SignResult {
  /** 64-byte FROST Schnorr signature */
  signature: Uint8Array;
}

// ---------------------------------------------------------------------------
// Session management
// ---------------------------------------------------------------------------

/**
 * Create a Signet session from a Google id_token.
 *
 * Flow: generate session keypair → prove JWT via bundler → auth with nodes.
 */
export async function createSignetSession(
  config: SignetConfig,
  idToken: string,
): Promise<SignetSession> {
  const { getPublicKey } = await import('@noble/secp256k1');

  // 1. Generate ephemeral session keypair
  const privateKey = randomBytes(32);
  const publicKeyBytes = getPublicKey(privateKey, true); // compressed
  const publicKeyHex = bytesToHex(publicKeyBytes);

  // 2. Get ZK proof from bundler
  const proofResult = await generateServerProof(config.bundlerUrl, idToken, publicKeyHex);

  // 3. Auth with all nodes
  const authRequest = {
    group_id: config.groupId.toLowerCase(),
    session_pub: publicKeyHex,
    proof: bytesToHex(proofResult.proof),
    sub: proofResult.sub,
    iss: proofResult.iss,
    exp: proofResult.exp,
    aud: proofResult.aud,
    azp: proofResult.azp,
    jwks_modulus: bytesToHex(proofResult.jwksModulus),
  };

  const results = await Promise.allSettled(
    config.nodeUrls.map((url) =>
      fetch(`${url}/v1/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(authRequest),
      }).then(async (res) => {
        if (!res.ok) {
          const body = await res.text();
          throw new Error(`${url}: ${res.status} — ${body}`);
        }
        return res.json();
      }),
    ),
  );

  const successes = results.filter(
    (r): r is PromiseFulfilledResult<unknown> => r.status === 'fulfilled',
  );

  if (successes.length === 0) {
    const reasons = (results as PromiseRejectedResult[]).map(
      (f) => f.reason?.message ?? String(f.reason),
    );
    throw new Error(`All Signet nodes rejected auth: ${reasons.join('; ')}`);
  }

  return {
    privateKey: new Uint8Array(privateKey),
    publicKeyHex,
    claims: {
      iss: proofResult.iss,
      sub: proofResult.sub,
      exp: proofResult.exp,
      aud: proofResult.aud,
      azp: proofResult.azp,
    },
    createdAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Keygen
// ---------------------------------------------------------------------------

/**
 * Create a sub-key via Signet FROST keygen.
 *
 * @param keySuffix - optional suffix for sub-key derivation (e.g. wallet ID hash)
 * @returns keyId, ethereumAddress, groupPublicKey
 */
export async function signetKeygen(
  config: SignetConfig,
  session: SignetSession,
  keySuffix?: string,
  curve: 'ecdsa_secp256k1' | 'schnorr_secp256k1' = 'ecdsa_secp256k1',
): Promise<KeygenResult> {
  const request = await buildSignedRequest(
    session,
    config.groupId,
    keySuffix,
  );

  const nodeUrl = config.nodeUrls[0]!;
  const res = await fetch(`${nodeUrl}/v1/keygen`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...request, curve }),
  });

  if (res.status === 409) {
    // Key already exists — return existing info
    const data = await res.json() as Record<string, string>;
    const keyId = deriveKeyId(session.claims, keySuffix);
    return {
      keyId: data.key_id ?? keyId,
      ethereumAddress: data.ethereum_address ?? '',
      groupPublicKey: data.public_key ?? '',
      alreadyExisted: true,
    };
  }

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Signet keygen failed: ${res.status} — ${body}`);
  }

  const data = await res.json() as Record<string, string>;
  return {
    keyId: data.key_id!,
    ethereumAddress: data.ethereum_address!,
    groupPublicKey: data.public_key!,
    alreadyExisted: false,
  };
}

// ---------------------------------------------------------------------------
// Sign
// ---------------------------------------------------------------------------

/**
 * Sign a 32-byte message hash via Signet FROST threshold signing.
 */
export async function signetSign(
  config: SignetConfig,
  session: SignetSession,
  messageHash: Uint8Array,
  keySuffix?: string,
  curve: 'ecdsa_secp256k1' | 'schnorr_secp256k1' = 'ecdsa_secp256k1',
): Promise<SignResult> {
  const request = await buildSignedSignRequest(
    session,
    config.groupId,
    messageHash,
    keySuffix,
  );

  const nodeUrl = config.nodeUrls[0]!;
  const res = await fetch(`${nodeUrl}/v1/sign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...request, curve }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Signet sign failed: ${res.status} — ${body}`);
  }

  const data = await res.json() as { signature: string; ecdsa_signature?: string };
  // Prefer ecdsa_signature (64-byte r||s) over signature (which may be Schnorr)
  const sigHex = data.ecdsa_signature ?? data.signature;
  return {
    signature: hexToBytes(sigHex),
  };
}

// ---------------------------------------------------------------------------
// Request signing (canonical hash + secp256k1 ECDSA)
// ---------------------------------------------------------------------------

function deriveKeyId(
  claims: { iss: string; sub: string },
  keySuffix?: string,
): string {
  const base = `${claims.iss}:${claims.sub}`;
  return keySuffix ? `${base}:${keySuffix}` : base;
}

interface SignedRequest {
  group_id: string;
  key_suffix?: string;
  session_pub: string;
  request_sig: string;
  nonce: string;
  timestamp: number;
}

interface SignedSignRequest extends SignedRequest {
  message_hash: string;
}

async function buildSignedRequest(
  session: SignetSession,
  groupId: string,
  keySuffix?: string,
): Promise<SignedRequest> {
  const normalizedGroupId = groupId.toLowerCase();
  const keyId = deriveKeyId(session.claims, keySuffix);
  const nonce = bytesToHex(randomBytes(16));
  const timestamp = Math.floor(Date.now() / 1000);

  const hash = canonicalRequestHash(normalizedGroupId, keyId, nonce, timestamp);
  const sig = await signHash(session.privateKey, hash);

  return {
    group_id: normalizedGroupId,
    key_suffix: keySuffix,
    session_pub: session.publicKeyHex,
    request_sig: bytesToHex(sig),
    nonce,
    timestamp,
  };
}

async function buildSignedSignRequest(
  session: SignetSession,
  groupId: string,
  messageHash: Uint8Array,
  keySuffix?: string,
): Promise<SignedSignRequest> {
  const normalizedGroupId = groupId.toLowerCase();
  const keyId = deriveKeyId(session.claims, keySuffix);
  const nonce = bytesToHex(randomBytes(16));
  const timestamp = Math.floor(Date.now() / 1000);

  const hash = canonicalRequestHash(normalizedGroupId, keyId, nonce, timestamp, messageHash);
  const sig = await signHash(session.privateKey, hash);

  return {
    group_id: normalizedGroupId,
    key_suffix: keySuffix,
    session_pub: session.publicKeyHex,
    request_sig: bytesToHex(sig),
    nonce,
    timestamp,
    message_hash: bytesToHex(messageHash),
  };
}

/**
 * Canonical request hash matching the Go node's format.
 * SHA256(groupID ":" keyID ":" nonce ":" timestamp_8BE [":" messageHash])
 */
function canonicalRequestHash(
  groupId: string,
  keyId: string,
  nonce: string,
  timestamp: number,
  messageHash?: Uint8Array,
): Uint8Array {
  const h = createHash('sha256');
  h.update(groupId);
  h.update(':');
  h.update(keyId);
  h.update(':');
  h.update(nonce);
  h.update(':');

  // timestamp as 8-byte big-endian
  const tsBuf = Buffer.alloc(8);
  tsBuf.writeBigUInt64BE(BigInt(timestamp));
  h.update(tsBuf);

  if (messageHash && messageHash.length > 0) {
    h.update(':');
    h.update(messageHash);
  }

  return new Uint8Array(h.digest());
}

/**
 * Sign a 32-byte hash with secp256k1 ECDSA.
 * Returns 64-byte [R || S] (no recovery byte).
 */
async function signHash(
  privateKey: Uint8Array,
  hash: Uint8Array,
): Promise<Uint8Array> {
  const { signAsync } = await import('@noble/secp256k1');
  const sig = await signAsync(hash, privateKey, { lowS: true, prehash: false });
  return new Uint8Array(sig);
}

// ---------------------------------------------------------------------------
// Server-side ZK proving via bundler
// ---------------------------------------------------------------------------

interface ProofResult {
  proof: Uint8Array;
  sub: string;
  iss: string;
  exp: number;
  aud: string;
  azp: string;
  jwksModulus: Uint8Array;
}

async function generateServerProof(
  bundlerUrl: string,
  jwt: string,
  sessionPubHex: string,
): Promise<ProofResult> {
  const res = await fetch(`${bundlerUrl}/v1/prove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jwt, session_pub: sessionPubHex }),
  });

  const result = await res.json() as Record<string, unknown>;

  if (!res.ok || result.error) {
    const msg = typeof result.error === 'string' ? result.error : JSON.stringify(result.error ?? result);
    throw new Error(`ZK proof generation failed: ${msg}`);
  }

  return {
    proof: hexToBytes(result.proof as string),
    sub: result.sub as string,
    iss: result.iss as string,
    exp: result.exp as number,
    aud: result.aud as string,
    azp: result.azp as string,
    jwksModulus: hexToBytes(result.jwks_modulus as string),
  };
}

// ---------------------------------------------------------------------------
// Hex helpers
// ---------------------------------------------------------------------------

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  return new Uint8Array(
    (clean.match(/.{2}/g) ?? []).map((b) => parseInt(b, 16)),
  );
}
