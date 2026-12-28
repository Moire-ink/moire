/**
 * Every key the relay uses is derived from RELAY_MASTER_SECRET. Losing the database therefore never loses a
 * key.
 */
import { createHmac, hkdfSync } from "node:crypto";
import { toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export class KeyRing {
  readonly #master: Buffer;
  readonly #cache = new Map<string, PrivateKeyAccount>();

  constructor(masterHex: string) {
    const clean = masterHex.trim().replace(/^0x/, "");
    if (!/^[0-9a-fA-F]{64,}$/.test(clean))
      throw new Error("RELAY_MASTER_SECRET must be at least 32 bytes of hex");
    if (/^(..)\1+$/.test(clean)) throw new Error("RELAY_MASTER_SECRET is a repeated byte, not a secret");
    this.#master = Buffer.from(clean, "hex");
  }

  #derive(info: string): PrivateKeyAccount {
    const hit = this.#cache.get(info);
    if (hit) return hit;
    for (let i = 0; ; i++) {
      const raw = toHex(
        new Uint8Array(hkdfSync("sha256", this.#master, "ink-vaults/relay/v1", `${info}#${i}`, 32)),
      );
      const n = BigInt(raw);
      if (n > 0n && n < N) {
        const account = privateKeyToAccount(raw as Hex);
        this.#cache.set(info, account);
        return account;
      }
    }
  }

  /** Bound to chain, factory, trader and index: a leaked key affects exactly one vault. */
  trading = (chainId: number, factory: Address, trader: Address, index: number): PrivateKeyAccount =>
    this.#derive(`trading:${chainId}:${factory.toLowerCase()}:${trader.toLowerCase()}:${index}`);

  setup = (chainId: number, factory: Address, trader: Address, index: number): PrivateKeyAccount =>
    this.#derive(`setup:${chainId}:${factory.toLowerCase()}:${trader.toLowerCase()}:${index}`);

  /** Signs vault creation approvals; its address goes into the factory. */
  approver = (): PrivateKeyAccount => this.#derive("approver");
  /** Sends keeper transactions and pays their gas. Holds a little ETH, never user money. */
  keeper = (): PrivateKeyAccount => this.#derive("keeper");

  /** A number only this relay can compute: proves later that it issued something. */
  tag = (info: string): bigint =>
    createHmac("sha256", this.#master).update(`tag:${info}`).digest().readBigUInt64BE(0);

  /** Short tag to check that two machines hold the same secret without showing it. */
  fingerprint = (): string =>
    createHmac("sha256", this.#master).update("fingerprint").digest("hex").slice(0, 8);

  toJSON(): string {
    return "[KeyRing]";
  }

  toString(): string {
    return "[KeyRing]";
  }
}
