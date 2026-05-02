/**
 * SignetSigner — ISigner implementation backed by Signet threshold signing.
 *
 * Keys live in Signet (FROST key shards across nodes). The daemon never
 * touches private key material. Signing goes through the Signet protocol:
 *   1. Authenticate session via ZK proof of Google JWT
 *   2. Keygen creates a FROST sub-key under the user's OAuth identity
 *   3. Sign hashes the structured payload and threshold-signs via FROST
 *
 * Session management: a Signet session is created lazily on first use
 * and cached for the lifetime of the user's OAuth token.
 */

import { createHash } from 'node:crypto';
import type { Hex } from 'viem';
import {
  hashTypedData,
  hashMessage,
  keccak256,
  serializeTransaction,
  type TransactionSerializableEIP1559,
  type TransactionSerializableLegacy,
} from 'viem';
import type {
  ISigner,
  SignPayload,
  SignerPrincipal,
  ChainType,
} from '@waiaas/core';
import type { SignetConfig, SignetSession } from './signet-client.js';
import { signetKeygen, signetSign } from './signet-client.js';
import type { SignetSessionStore } from './signet-session-store.js';

// ---------------------------------------------------------------------------
// SignetSigner
// ---------------------------------------------------------------------------

export class SignetSigner implements ISigner {
  private readonly config: SignetConfig;
  private readonly sessionStore: SignetSessionStore;

  constructor(config: SignetConfig, sessionStore: SignetSessionStore) {
    this.config = config;
    this.sessionStore = sessionStore;
  }

  async createKey(
    params: {
      walletId: string;
      chain: ChainType;
      network: string;
      curve: 'secp256k1' | 'ed25519';
    },
    principal: SignerPrincipal,
  ): Promise<{ publicKey: string; signerKeyRef: string }> {
    const session = await this.getSession(principal);

    // Use a hash of the walletId as the key suffix to create a unique sub-key
    const keySuffix = createHash('sha256')
      .update(params.walletId)
      .digest('hex')
      .slice(0, 16);

    const result = await signetKeygen(this.config, session, keySuffix);

    return {
      publicKey: result.ethereumAddress,
      // Store the key_id so we can sign with it later
      signerKeyRef: result.keyId,
    };
  }

  async sign(
    params: {
      walletId: string;
      signerKeyRef?: string;
      payload: SignPayload;
    },
    principal: SignerPrincipal,
  ): Promise<{ signature: Uint8Array; recoveryId?: number }> {
    const session = await this.getSession(principal);
    const messageHash = this.hashPayload(params.payload);

    // Extract the key suffix from the signerKeyRef
    // signerKeyRef format: "iss:sub:suffix"
    const keySuffix = this.extractKeySuffix(params.signerKeyRef, session);

    const result = await signetSign(this.config, session, messageHash, keySuffix);

    return {
      signature: result.signature,
      // FROST Schnorr signatures don't have a recovery ID in the same sense as ECDSA.
      // For EVM compatibility (which expects r,s,v), the caller may need to
      // try both recovery IDs. This is a known limitation of Schnorr on EVM.
      recoveryId: undefined,
    };
  }

  async signHex(
    params: {
      walletId: string;
      signerKeyRef?: string;
      payload: SignPayload;
    },
    principal: SignerPrincipal,
  ): Promise<string> {
    const { signature } = await this.sign(params, principal);
    return `0x${Buffer.from(signature).toString('hex')}`;
  }

  async hasKey(_walletId: string): Promise<boolean> {
    // For Signet, we'd need to query the node for key existence.
    // For the POC, assume the key exists if signerKeyRef is stored on the wallet.
    return true;
  }

  async deleteKey(_walletId: string, _principal: SignerPrincipal): Promise<void> {
    // Key deletion in Signet requires all nodes to delete their shards.
    // Deferred for the POC.
  }

  // ---------------------------------------------------------------------------
  // Session management
  // ---------------------------------------------------------------------------

  private async getSession(principal: SignerPrincipal): Promise<SignetSession> {
    const idToken = principal.delegationToken
      ?? (principal.getAccessToken ? await principal.getAccessToken() : undefined);

    if (!idToken) {
      throw new Error('SignetSigner requires a delegationToken or getAccessToken on the principal');
    }

    // Session store handles caching and re-auth
    return this.sessionStore.getSession(idToken);
  }

  // ---------------------------------------------------------------------------
  // Payload hashing
  // ---------------------------------------------------------------------------

  /**
   * Hash a structured payload into a 32-byte digest for signing.
   *
   * Each payload kind produces the hash that the corresponding chain
   * would verify against.
   */
  private hashPayload(payload: SignPayload): Uint8Array {
    switch (payload.kind) {
      case 'evm-tx': {
        // Hash the unsigned serialized transaction (keccak256)
        const serialized = payload.maxFeePerGas != null
          ? serializeTransaction({
              type: 'eip1559',
              to: payload.to as Hex | undefined,
              value: payload.value,
              data: payload.data as Hex | undefined,
              nonce: payload.nonce,
              chainId: payload.chainId,
              gas: payload.gasLimit,
              maxFeePerGas: payload.maxFeePerGas,
              maxPriorityFeePerGas: payload.maxPriorityFeePerGas,
            } satisfies TransactionSerializableEIP1559)
          : serializeTransaction({
              type: 'legacy',
              to: payload.to as Hex | undefined,
              value: payload.value,
              data: payload.data as Hex | undefined,
              nonce: payload.nonce,
              chainId: payload.chainId,
              gas: payload.gasLimit,
              gasPrice: payload.gasPrice,
            } satisfies TransactionSerializableLegacy);
        const hash = keccak256(serialized);
        return hexToBytes(hash);
      }

      case 'evm-personal-message': {
        const message = typeof payload.message === 'string'
          ? payload.message.startsWith('0x')
            ? { raw: payload.message as Hex }
            : payload.message
          : { raw: `0x${Buffer.from(payload.message).toString('hex')}` as Hex };
        const hash = hashMessage(message);
        return hexToBytes(hash);
      }

      case 'evm-typed-data': {
        const hash = hashTypedData({
          domain: {
            name: payload.domain.name,
            version: payload.domain.version,
            chainId: payload.domain.chainId != null ? BigInt(payload.domain.chainId) : undefined,
            verifyingContract: payload.domain.verifyingContract as Hex | undefined,
          },
          types: payload.types,
          primaryType: payload.primaryType,
          message: payload.message,
        });
        return hexToBytes(hash);
      }

      case 'solana-tx':
        // Solana signs the raw message bytes directly (Ed25519)
        return new Uint8Array(
          createHash('sha256').update(payload.messageBytes).digest(),
        );

      case 'solana-message':
        return new Uint8Array(
          createHash('sha256').update(payload.bytes).digest(),
        );

      default: {
        const _exhaustive: never = payload;
        throw new Error(`Unknown payload kind: ${(_exhaustive as SignPayload).kind}`);
      }
    }
  }

  private extractKeySuffix(
    signerKeyRef: string | undefined,
    session: SignetSession,
  ): string | undefined {
    if (!signerKeyRef) return undefined;
    // signerKeyRef format: "iss:sub:suffix" — extract everything after iss:sub:
    const prefix = `${session.claims.iss}:${session.claims.sub}:`;
    if (signerKeyRef.startsWith(prefix)) {
      return signerKeyRef.slice(prefix.length);
    }
    // If it doesn't match the expected format, use it as-is
    return signerKeyRef;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  return new Uint8Array(
    (clean.match(/.{2}/g) ?? []).map((b) => parseInt(b, 16)),
  );
}
