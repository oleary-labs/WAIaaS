/**
 * ISigner — abstract signing interface for WAIaaS.
 *
 * Replaces the direct use of ILocalKeyStore at signing call sites.
 * Two implementations:
 *   - LocalSigner: wraps ILocalKeyStore (decrypt → sign → release internally)
 *   - SignetSigner: calls Signet's /v1/sign with a delegation token
 *
 * The caller never sees raw private key bytes. The signer produces
 * signatures from structured payloads.
 *
 * @see ILocalKeyStore — the legacy interface this abstracts over
 * @see DESIGN-SCOPED-SUBKEYS.md — Signet sub-key and delegation token design
 */

import type { ChainType } from '../enums/chain.js';

// ---------------------------------------------------------------------------
// Sign Payloads — structured intent, not opaque bytes
// ---------------------------------------------------------------------------

/** EIP-712 typed data domain (matches viem's TypedDataDomain). */
export interface Eip712Domain {
  name?: string;
  version?: string;
  chainId?: bigint | number;
  verifyingContract?: string;
}

/** EVM transaction fields for signing. */
export interface EvmTransactionPayload {
  kind: 'evm-tx';
  /** Chain ID (e.g. 1 for mainnet, 11155111 for Sepolia). */
  chainId: number;
  to?: string;
  value?: bigint;
  data?: string;
  nonce: number;
  gasLimit: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  gasPrice?: bigint;
}

/** EIP-191 personal message signing. */
export interface EvmPersonalMessagePayload {
  kind: 'evm-personal-message';
  /** Raw message bytes or UTF-8 string. */
  message: string | Uint8Array;
}

/** EIP-712 structured typed data signing (used by x402 EIP-3009, etc). */
export interface EvmTypedDataPayload {
  kind: 'evm-typed-data';
  domain: Eip712Domain;
  types: Record<string, Array<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, unknown>;
}

/** Solana transaction message signing. */
export interface SolanaTxPayload {
  kind: 'solana-tx';
  /** Compiled transaction message bytes. */
  messageBytes: Uint8Array;
}

/** Solana off-chain message signing. */
export interface SolanaMessagePayload {
  kind: 'solana-message';
  bytes: Uint8Array;
}

/**
 * Discriminated union of all signable payload types.
 *
 * Structured payloads serve three purposes:
 * 1. Audit: both WAIaaS and Signet can log what was signed in human-readable form.
 * 2. UX guardrails: catch obvious mistakes before hitting the signer.
 * 3. Forward-compatibility: Signet scoped sub-keys can verify payload targets
 *    against the key's scope binding.
 */
export type SignPayload =
  | EvmTransactionPayload
  | EvmPersonalMessagePayload
  | EvmTypedDataPayload
  | SolanaTxPayload
  | SolanaMessagePayload;

// ---------------------------------------------------------------------------
// Signer Principal — who is requesting the operation
// ---------------------------------------------------------------------------

/**
 * Identity context for a signing operation.
 *
 * For LocalSigner: masterPassword is used to decrypt the keystore.
 * For SignetSigner: delegationToken or getAccessToken provides auth
 * to Signet's /v1/sign endpoint.
 */
export interface SignerPrincipal {
  /** Signet delegation token (long-lived, per-wallet). */
  delegationToken?: string;
  /** OAuth access token getter (lazy, refresh-aware). */
  getAccessToken?: () => Promise<string>;
  /** Legacy: master password for LocalSigner key decryption. */
  masterPassword?: string;
}

// ---------------------------------------------------------------------------
// ISigner interface
// ---------------------------------------------------------------------------

export interface ISigner {
  /**
   * Generate a new key pair for a wallet.
   *
   * LocalSigner: generates locally, encrypts with master password.
   * SignetSigner: calls Signet /v1/keygen to create a sub-key.
   *
   * @returns publicKey (hex or base58) and an opaque signerKeyRef
   *          that the caller persists on the wallet record for future sign calls.
   *          For LocalSigner, signerKeyRef is the walletId itself.
   *          For SignetSigner, it's the Signet key_id.
   */
  createKey(
    params: {
      walletId: string;
      chain: ChainType;
      network: string;
      curve: 'secp256k1' | 'ed25519';
    },
    principal: SignerPrincipal,
  ): Promise<{ publicKey: string; signerKeyRef: string }>;

  /**
   * Sign a structured payload.
   *
   * LocalSigner: decrypts key, signs via viem/adapter, releases key.
   * SignetSigner: sends structured payload to Signet /v1/sign.
   *
   * @returns Raw signature bytes and optional recovery ID (EVM).
   */
  sign(
    params: {
      walletId: string;
      signerKeyRef?: string;
      payload: SignPayload;
    },
    principal: SignerPrincipal,
  ): Promise<{ signature: Uint8Array; recoveryId?: number }>;

  /**
   * Sign and return a hex-encoded signature string.
   * Convenience wrapper over sign() for EVM call sites that expect 0x-prefixed sigs.
   */
  signHex(
    params: {
      walletId: string;
      signerKeyRef?: string;
      payload: SignPayload;
    },
    principal: SignerPrincipal,
  ): Promise<string>;

  /** Check if this signer has a key for the given wallet. */
  hasKey(walletId: string): Promise<boolean>;

  /** Delete key material for a wallet. */
  deleteKey(walletId: string, principal: SignerPrincipal): Promise<void>;
}
