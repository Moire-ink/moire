/**
 * EIP-712 payloads, order digests, nonces and the order appendix for Nado. Checked against SDK output and
 * live mainnet digests in test/.
 */
import { randomInt } from "node:crypto";
import { concatHex, getAddress, hashTypedData, pad, toHex, type Address, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { OrderTypeId } from "../risk/types.ts";

const TYPES = {
  Order: [
    { name: "sender", type: "bytes32" },
    { name: "priceX18", type: "int128" },
    { name: "amount", type: "int128" },
    { name: "expiration", type: "uint64" },
    { name: "nonce", type: "uint64" },
    { name: "appendix", type: "uint128" },
  ],
  Cancellation: [
    { name: "sender", type: "bytes32" },
    { name: "productIds", type: "uint32[]" },
    { name: "digests", type: "bytes32[]" },
    { name: "nonce", type: "uint64" },
  ],
  CancellationProducts: [
    { name: "sender", type: "bytes32" },
    { name: "productIds", type: "uint32[]" },
    { name: "nonce", type: "uint64" },
  ],
  AddOrderSigner: [
    { name: "sender", type: "bytes32" },
    { name: "signer", type: "bytes32" },
    { name: "nonce", type: "uint64" },
  ],
} as const;

export interface NadoOrder {
  sender: Hex;
  priceX18: bigint;
  amount: bigint;
  expiration: bigint;
  nonce: bigint;
  appendix: bigint;
}

const domain = (chainId: number, verifyingContract: Address) =>
  ({ name: "Nado", version: "0.0.1", chainId, verifyingContract }) as const;

/**
 * Orders are signed against a pseudo-address made of the product id; everything else against the endpoint.
 */
export const orderVerifier = (productId: number): Address => pad(toHex(productId), { size: 20 });

export const orderTypedData = (chainId: number, productId: number, message: NadoOrder) =>
  ({
    domain: domain(chainId, orderVerifier(productId)),
    types: { Order: TYPES.Order },
    primaryType: "Order",
    message,
  }) as const;

export const orderDigest = (chainId: number, productId: number, o: NadoOrder): Hex =>
  hashTypedData(orderTypedData(chainId, productId, o));

export const signOrder = (
  a: PrivateKeyAccount,
  chainId: number,
  productId: number,
  o: NadoOrder,
): Promise<Hex> => a.signTypedData(orderTypedData(chainId, productId, o));

export const signCancel = (
  a: PrivateKeyAccount,
  chainId: number,
  endpoint: Address,
  m: { sender: Hex; productIds: number[]; digests: Hex[]; nonce: bigint },
): Promise<Hex> =>
  a.signTypedData({
    domain: domain(chainId, endpoint),
    types: { Cancellation: TYPES.Cancellation },
    primaryType: "Cancellation",
    message: m,
  });

export const signCancelProducts = (
  a: PrivateKeyAccount,
  chainId: number,
  endpoint: Address,
  m: { sender: Hex; productIds: number[]; nonce: bigint },
): Promise<Hex> =>
  a.signTypedData({
    domain: domain(chainId, endpoint),
    types: { CancellationProducts: TYPES.CancellationProducts },
    primaryType: "CancellationProducts",
    message: m,
  });

export const signAddOrderSigner = (
  a: PrivateKeyAccount,
  chainId: number,
  endpoint: Address,
  m: { sender: Hex; signer: Hex; nonce: bigint },
): Promise<Hex> =>
  a.signTypedData({
    domain: domain(chainId, endpoint),
    types: { AddOrderSigner: TYPES.AddOrderSigner },
    primaryType: "AddOrderSigner",
    message: m,
  });

/** address ++ bytes12("default") */
export const subaccountOf = (owner: Address): Hex =>
  concatHex([owner.toLowerCase() as Hex, "0x64656661756c740000000000"]);

export const ownerOf = (subaccount: string): Address => subaccount.slice(0, 42).toLowerCase() as Address;

export const signerBytes32 = (a: Address): Hex =>
  pad(getAddress(a).toLowerCase() as Hex, { size: 32, dir: "right" });

/**
 * Order and cancel nonces carry their own expiry: the matching engine ignores them after `recvTimeMs`.
 * That makes an unanswered request safe to resolve: once the time has passed it can no longer land.
 */
export const makeNonce = (recvTimeMs: number, salt = randomInt(1 << 20)): bigint =>
  (BigInt(recvTimeMs) << 20n) + BigInt(salt);

export const recvTimeOf = (nonce: bigint): number => Number(nonce >> 20n);

export interface Builder {
  id: number;
  feeRate: number;
}

/**
 * Built only here, from checked fields. A client can never supply an appendix, so isolated, trigger and TWAP
 * bits are always zero.
 */
export function makeAppendix(orderType: OrderTypeId, reduceOnly: boolean, builder: Builder | null): bigint {
  let a = 1n | (BigInt(orderType) << 9n);
  if (reduceOnly) a |= 1n << 11n;
  if (builder) {
    if (!Number.isInteger(builder.id) || builder.id < 1 || builder.id > 65535)
      throw new Error("builder id out of range");
    if (!Number.isInteger(builder.feeRate) || builder.feeRate < 0 || builder.feeRate > 1023)
      throw new Error("builder fee rate out of range");
    a |= (BigInt(builder.feeRate) << 38n) | (BigInt(builder.id) << 48n);
  }
  return a;
}
