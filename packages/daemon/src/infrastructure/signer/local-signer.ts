/**
 * LocalSigner — ISigner implementation wrapping LocalKeyStore.
 *
 * Encapsulates the decrypt → sign → release pattern so that callers
 * never see raw private key bytes. Existing LocalKeyStore is unchanged;
 * this is a facade that adapts it to the ISigner interface.
 *
 * For EVM signing, delegates to viem's privateKeyToAccount.
 * For Solana signing, delegates to @solana/kit signBytes.
 */

import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type {
  ISigner,
  SignPayload,
  SignerPrincipal,
  ChainType,
} from '@waiaas/core';
import type { LocalKeyStore } from '../keystore/keystore.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toHexKey(key: Uint8Array): Hex {
  return `0x${Buffer.from(key).toString('hex')}` as Hex;
}

function sigHexToBytes(sig: string): { signature: Uint8Array; recoveryId?: number } {
  // viem signatures are 0x-prefixed, 65 bytes (r[32] + s[32] + v[1])
  const raw = Buffer.from(sig.replace('0x', ''), 'hex');
  const v = raw[64];
  return {
    signature: new Uint8Array(raw.buffer, raw.byteOffset, 64),
    recoveryId: v !== undefined ? v - 27 : undefined,
  };
}

// ---------------------------------------------------------------------------
// LocalSigner
// ---------------------------------------------------------------------------

export class LocalSigner implements ISigner {
  constructor(
    private readonly keyStore: LocalKeyStore,
    private readonly getMasterPassword: () => string,
  ) {}

  async createKey(
    params: {
      walletId: string;
      chain: ChainType;
      network: string;
      curve: 'secp256k1' | 'ed25519';
    },
    _principal: SignerPrincipal,
  ): Promise<{ publicKey: string; signerKeyRef: string }> {
    const masterPassword = this.getMasterPassword();
    const result = await this.keyStore.generateKeyPair(
      params.walletId,
      params.chain,
      params.network,
      masterPassword,
    );
    return {
      publicKey: result.publicKey,
      // For local keys, the signerKeyRef is just the walletId itself
      signerKeyRef: params.walletId,
    };
  }

  async sign(
    params: {
      walletId: string;
      signerKeyRef?: string;
      payload: SignPayload;
    },
    _principal: SignerPrincipal,
  ): Promise<{ signature: Uint8Array; recoveryId?: number }> {
    const sig = await this.signHex(params, _principal);
    return sigHexToBytes(sig);
  }

  async signHex(
    params: {
      walletId: string;
      signerKeyRef?: string;
      payload: SignPayload;
    },
    _principal: SignerPrincipal,
  ): Promise<string> {
    const masterPassword = this.getMasterPassword();
    let privateKey: Uint8Array | null = null;

    try {
      privateKey = await this.keyStore.decryptPrivateKey(params.walletId, masterPassword);

      switch (params.payload.kind) {
        case 'evm-tx':
          return await this.signEvmTx(privateKey, params.payload);

        case 'evm-personal-message':
          return await this.signEvmPersonalMessage(privateKey, params.payload);

        case 'evm-typed-data':
          return await this.signEvmTypedData(privateKey, params.payload);

        case 'solana-tx':
        case 'solana-message':
          return await this.signSolana(privateKey, params.payload);

        default: {
          const _exhaustive: never = params.payload;
          throw new Error(`Unknown payload kind: ${(_exhaustive as SignPayload).kind}`);
        }
      }
    } finally {
      if (privateKey) {
        this.keyStore.releaseKey(privateKey);
      }
    }
  }

  async hasKey(walletId: string): Promise<boolean> {
    return this.keyStore.hasKey(walletId);
  }

  async deleteKey(walletId: string, _principal: SignerPrincipal): Promise<void> {
    return this.keyStore.deleteKey(walletId);
  }

  // ---------------------------------------------------------------------------
  // EVM signing
  // ---------------------------------------------------------------------------

  private async signEvmTx(
    privateKey: Uint8Array,
    payload: Extract<SignPayload, { kind: 'evm-tx' }>,
  ): Promise<string> {
    const account = privateKeyToAccount(toHexKey(privateKey));

    // viem's account.signTransaction returns a serialized+signed tx hex.
    // viem requires discriminated tx types — branch on EIP-1559 vs legacy.
    if (payload.maxFeePerGas != null) {
      return await account.signTransaction({
        type: 'eip1559' as const,
        to: payload.to as Hex | undefined,
        value: payload.value,
        data: payload.data as Hex | undefined,
        nonce: payload.nonce,
        chainId: payload.chainId,
        gas: payload.gasLimit,
        maxFeePerGas: payload.maxFeePerGas,
        maxPriorityFeePerGas: payload.maxPriorityFeePerGas,
      });
    }
    return await account.signTransaction({
      type: 'legacy' as const,
      to: payload.to as Hex | undefined,
      value: payload.value,
      data: payload.data as Hex | undefined,
      nonce: payload.nonce,
      chainId: payload.chainId,
      gas: payload.gasLimit,
      gasPrice: payload.gasPrice,
    });
  }

  private async signEvmPersonalMessage(
    privateKey: Uint8Array,
    payload: Extract<SignPayload, { kind: 'evm-personal-message' }>,
  ): Promise<string> {
    const account = privateKeyToAccount(toHexKey(privateKey));
    const message = typeof payload.message === 'string'
      ? payload.message.startsWith('0x')
        ? { raw: payload.message as Hex }
        : payload.message
      : { raw: toHexKey(payload.message) };
    return await account.signMessage({ message });
  }

  private async signEvmTypedData(
    privateKey: Uint8Array,
    payload: Extract<SignPayload, { kind: 'evm-typed-data' }>,
  ): Promise<string> {
    const account = privateKeyToAccount(toHexKey(privateKey));
    return await account.signTypedData({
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
  }

  // ---------------------------------------------------------------------------
  // Solana signing
  // ---------------------------------------------------------------------------

  private async signSolana(
    privateKey: Uint8Array,
    payload: Extract<SignPayload, { kind: 'solana-tx' | 'solana-message' }>,
  ): Promise<string> {
    // Dynamic import to avoid pulling Solana deps when only using EVM
    const { signBytes, createKeyPairFromBytes, createKeyPairFromPrivateKeyBytes } =
      await import('@solana/kit');

    const keyPair = privateKey.length === 64
      ? await createKeyPairFromBytes(privateKey)
      : await createKeyPairFromPrivateKeyBytes(privateKey.slice(0, 32));

    const bytes = payload.kind === 'solana-tx'
      ? payload.messageBytes
      : payload.bytes;

    const sig = await signBytes(keyPair.privateKey, bytes);
    return `0x${Buffer.from(sig).toString('hex')}`;
  }
}
