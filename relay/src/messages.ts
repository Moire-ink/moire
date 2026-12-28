/**
 * EIP-712 messages between the website, the factory and the relay. Documented in API.md; change both
 * together.
 */
import { hashTypedData, type Address, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { parseHandle } from "./public-apis.ts";
import type { OrderRequest, OrderTypeId } from "./risk/types.ts";

export const relayDomain = (chainId: number, factory: Address) =>
  ({ name: "moire", version: "1", chainId, verifyingContract: factory }) as const;

export const factoryDomain = (chainId: number, factory: Address) =>
  ({ name: "InkVaults", version: "1", chainId, verifyingContract: factory }) as const;

export const TYPES = {
  OrderIntent: [
    { name: "vault", type: "address" },
    { name: "productId", type: "uint32" },
    { name: "isBuy", type: "bool" },
    { name: "priceX18", type: "uint128" },
    { name: "amountX18", type: "uint128" },
    { name: "orderType", type: "uint8" },
    { name: "reduceOnly", type: "bool" },
    { name: "expiration", type: "uint64" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  CancelIntent: [
    { name: "vault", type: "address" },
    { name: "digests", type: "bytes32[]" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  AdminAction: [
    { name: "action", type: "string" },
    { name: "vault", type: "address" },
    { name: "reason", type: "string" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  XLink: [
    { name: "trader", type: "address" },
    { name: "handle", type: "string" },
    { name: "nonce", type: "uint64" },
    { name: "expiry", type: "uint64" },
  ],
  TraderAdminAction: [
    { name: "action", type: "string" },
    { name: "trader", type: "address" },
    { name: "params", type: "string" },
    { name: "reason", type: "string" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  TradingSession: [
    { name: "vault", type: "address" },
    { name: "sessionKey", type: "address" },
    { name: "scope", type: "string" },
    { name: "expiry", type: "uint64" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  SessionRevoke: [
    { name: "vault", type: "address" },
    { name: "sessionKey", type: "address" },
    { name: "cancelOrders", type: "bool" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  StreamAccess: [
    { name: "vault", type: "address" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  ReplaceIntent: [
    { name: "vault", type: "address" },
    { name: "replaces", type: "bytes32" },
    { name: "productId", type: "uint32" },
    { name: "isBuy", type: "bool" },
    { name: "priceX18", type: "uint128" },
    { name: "amountX18", type: "uint128" },
    { name: "orderType", type: "uint8" },
    { name: "reduceOnly", type: "bool" },
    { name: "expiration", type: "uint64" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  CloseIntent: [
    { name: "vault", type: "address" },
    { name: "productId", type: "uint32" },
    { name: "amountX18", type: "uint128" },
    { name: "slippageBps", type: "uint16" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  TriggerIntent: [
    { name: "vault", type: "address" },
    { name: "productId", type: "uint32" },
    { name: "isBuy", type: "bool" },
    { name: "triggerPriceX18", type: "uint128" },
    { name: "triggerAbove", type: "bool" },
    { name: "amountX18", type: "uint128" },
    { name: "slippageBps", type: "uint16" },
    { name: "expiration", type: "uint64" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  ConditionalIntent: [
    { name: "vault", type: "address" },
    { name: "productId", type: "uint32" },
    { name: "isBuy", type: "bool" },
    { name: "reduceOnly", type: "bool" },
    { name: "triggerPriceX18", type: "uint128" },
    { name: "triggerAbove", type: "bool" },
    { name: "trailBps", type: "uint16" },
    { name: "trailX18", type: "uint128" },
    { name: "amountX18", type: "uint128" },
    { name: "shareBps", type: "uint16" },
    { name: "limitPriceX18", type: "uint128" },
    { name: "slippageBps", type: "uint16" },
    { name: "attachedTo", type: "bytes32" },
    { name: "expiration", type: "uint64" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  TriggerEdit: [
    { name: "vault", type: "address" },
    { name: "id", type: "bytes32" },
    { name: "triggerPriceX18", type: "uint128" },
    { name: "trailBps", type: "uint16" },
    { name: "trailX18", type: "uint128" },
    { name: "amountX18", type: "uint128" },
    { name: "shareBps", type: "uint16" },
    { name: "limitPriceX18", type: "uint128" },
    { name: "slippageBps", type: "uint16" },
    { name: "expiration", type: "uint64" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  ReverseIntent: [
    { name: "vault", type: "address" },
    { name: "productId", type: "uint32" },
    { name: "slippageBps", type: "uint16" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  CloseAllIntent: [
    { name: "vault", type: "address" },
    { name: "slippageBps", type: "uint16" },
    { name: "cancelOrders", type: "bool" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  CancelAllIntent: [
    { name: "vault", type: "address" },
    { name: "productId", type: "uint32" },
    { name: "triggers", type: "bool" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
  LadderIntent: [
    { name: "vault", type: "address" },
    { name: "productId", type: "uint32" },
    { name: "isBuy", type: "bool" },
    { name: "fromPriceX18", type: "uint128" },
    { name: "toPriceX18", type: "uint128" },
    { name: "count", type: "uint8" },
    { name: "amountX18", type: "uint128" },
    { name: "sizing", type: "uint8" },
    { name: "orderType", type: "uint8" },
    { name: "expiration", type: "uint64" },
    { name: "nonce", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
} as const;

export const APPROVAL_TYPES = {
  VaultApproval: [
    { name: "trader", type: "address" },
    { name: "tradingKey", type: "address" },
    { name: "setupKey", type: "address" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export interface OrderIntent {
  vault: Address;
  productId: number;
  isBuy: boolean;
  priceX18: bigint;
  amountX18: bigint;
  orderType: OrderTypeId;
  reduceOnly: boolean;
  expiration: bigint;
  nonce: bigint;
  deadline: bigint;
}

export interface CancelIntent {
  vault: Address;
  digests: Hex[];
  nonce: bigint;
  deadline: bigint;
}

export const ADMIN_ACTIONS = [
  "kill",
  "resume",
  "halt_vault",
  "unwind_vault",
  "widen_unwind_vault",
  "resume_vault",
] as const;

export type AdminActionName = (typeof ADMIN_ACTIONS)[number];

export interface AdminAction {
  action: AdminActionName;
  vault: Address;
  reason: string;
  nonce: bigint;
  deadline: bigint;
}

/** Links the trader's X account to the wallet. `nonce` comes from the relay. */
export interface XLink {
  trader: Address;
  handle: string;
  nonce: bigint;
  expiry: bigint;
}

export const TRADER_ACTIONS = [
  "approve_trader",
  "refuse_trader",
  "clear_trader",
  "unlink_x",
  "set_rules",
  "reset_rules",
  "read_log",
] as const;

export interface TraderAdminAction {
  action: (typeof TRADER_ACTIONS)[number];
  trader: Address;
  params: string;
  reason: string;
  nonce: bigint;
  deadline: bigint;
}

/** The only thing a session may be for. Part of the signed message, so the wallet shows it. */
export const SESSION_SCOPE = "Place and cancel orders of this vault. No withdrawals, no settings.";

export interface TradingSession {
  vault: Address;
  sessionKey: Address;
  scope: string;
  expiry: bigint;
  nonce: bigint;
  deadline: bigint;
}

export interface SessionRevoke {
  vault: Address;
  /** Zero: all. */
  sessionKey: Address;
  cancelOrders: boolean;
  nonce: bigint;
  deadline: bigint;
}

export interface StreamAccess {
  vault: Address;
  nonce: bigint;
  deadline: bigint;
}

export interface ReplaceIntent extends OrderIntent {
  replaces: Hex;
}

/** `amountX18` 0: the whole position. */
export interface CloseIntent {
  vault: Address;
  productId: number;
  amountX18: bigint;
  slippageBps: number;
  nonce: bigint;
  deadline: bigint;
}

export interface TriggerIntent {
  vault: Address;
  productId: number;
  isBuy: boolean;
  triggerPriceX18: bigint;
  triggerAbove: boolean;
  amountX18: bigint;
  slippageBps: number;
  expiration: bigint;
  nonce: bigint;
  deadline: bigint;
}

interface Values {
  triggerPriceX18: bigint;
  trailBps: number;
  trailX18: bigint;
  amountX18: bigint;
  shareBps: number;
  limitPriceX18: bigint;
  slippageBps: number;
  expiration: bigint;
  nonce: bigint;
  deadline: bigint;
}

export interface ConditionalIntent extends Values {
  vault: Address;
  productId: number;
  isBuy: boolean;
  reduceOnly: boolean;
  triggerAbove: boolean;
  attachedTo: Hex;
}

export interface TriggerEdit extends Values {
  vault: Address;
  id: Hex;
}

export interface ReverseIntent {
  vault: Address;
  productId: number;
  slippageBps: number;
  nonce: bigint;
  deadline: bigint;
}

export interface CloseAllIntent {
  vault: Address;
  slippageBps: number;
  cancelOrders: boolean;
  nonce: bigint;
  deadline: bigint;
}

/** `productId` 0: all markets. */
export interface CancelAllIntent {
  vault: Address;
  productId: number;
  triggers: boolean;
  nonce: bigint;
  deadline: bigint;
}

/** `sizing`: 0 even, 1 growing towards `to`, 2 shrinking. */
export interface LadderIntent {
  vault: Address;
  productId: number;
  isBuy: boolean;
  fromPriceX18: bigint;
  toPriceX18: bigint;
  count: number;
  amountX18: bigint;
  sizing: number;
  orderType: OrderTypeId;
  expiration: bigint;
  nonce: bigint;
  deadline: bigint;
}

export const NOTHING = "0x0000000000000000000000000000000000000000000000000000000000000000" as Hex;

export interface Messages {
  ConditionalIntent: ConditionalIntent;
  TriggerEdit: TriggerEdit;
  ReverseIntent: ReverseIntent;
  CloseAllIntent: CloseAllIntent;
  CancelAllIntent: CancelAllIntent;
  LadderIntent: LadderIntent;
  TradingSession: TradingSession;
  SessionRevoke: SessionRevoke;
  StreamAccess: StreamAccess;
  ReplaceIntent: ReplaceIntent;
  CloseIntent: CloseIntent;
  TriggerIntent: TriggerIntent;
}

/** Typed data and hash of the newer messages. */
export const messageData = <K extends keyof Messages>(
  chainId: number,
  factory: Address,
  type: K,
  message: Messages[K],
) =>
  ({
    domain: relayDomain(chainId, factory),
    types: { [type]: TYPES[type] },
    primaryType: type,
    message,
  }) as never;

export const messageHash = <K extends keyof Messages>(
  chainId: number,
  factory: Address,
  type: K,
  message: Messages[K],
): Hex => hashTypedData(messageData(chainId, factory, type, message));

export const orderIntentData = (chainId: number, factory: Address, message: OrderIntent) =>
  ({
    domain: relayDomain(chainId, factory),
    types: { OrderIntent: TYPES.OrderIntent },
    primaryType: "OrderIntent",
    message,
  }) as const;

export const cancelIntentData = (chainId: number, factory: Address, message: CancelIntent) =>
  ({
    domain: relayDomain(chainId, factory),
    types: { CancelIntent: TYPES.CancelIntent },
    primaryType: "CancelIntent",
    message,
  }) as const;

export const adminActionData = (chainId: number, factory: Address, message: AdminAction) =>
  ({
    domain: relayDomain(chainId, factory),
    types: { AdminAction: TYPES.AdminAction },
    primaryType: "AdminAction",
    message,
  }) as const;

export const xLinkData = (chainId: number, factory: Address, message: XLink) =>
  ({
    domain: relayDomain(chainId, factory),
    types: { XLink: TYPES.XLink },
    primaryType: "XLink",
    message,
  }) as const;

export const traderAdminData = (chainId: number, factory: Address, message: TraderAdminAction) =>
  ({
    domain: relayDomain(chainId, factory),
    types: { TraderAdminAction: TYPES.TraderAdminAction },
    primaryType: "TraderAdminAction",
    message,
  }) as const;

export const xLinkHash = (chainId: number, factory: Address, m: XLink): Hex =>
  hashTypedData(xLinkData(chainId, factory, m));

export const traderAdminHash = (chainId: number, factory: Address, m: TraderAdminAction): Hex =>
  hashTypedData(traderAdminData(chainId, factory, m));

export const orderIntentHash = (chainId: number, factory: Address, m: OrderIntent): Hex =>
  hashTypedData(orderIntentData(chainId, factory, m));

export const cancelIntentHash = (chainId: number, factory: Address, m: CancelIntent): Hex =>
  hashTypedData(cancelIntentData(chainId, factory, m));

export const adminActionHash = (chainId: number, factory: Address, m: AdminAction): Hex =>
  hashTypedData(adminActionData(chainId, factory, m));

export const signVaultApproval = (
  approver: PrivateKeyAccount,
  chainId: number,
  factory: Address,
  message: { trader: Address; tradingKey: Address; setupKey: Address; deadline: bigint },
): Promise<Hex> =>
  approver.signTypedData({
    domain: factoryDomain(chainId, factory),
    types: APPROVAL_TYPES,
    primaryType: "VaultApproval",
    message,
  });

// --- parsing of untrusted JSON ---
export class BadRequest extends Error {}

const rec = (v: unknown): Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new BadRequest("expected an object");
  return v as Record<string, unknown>;
};

const uint = (v: unknown, name: string, bits: number): bigint => {
  let n: bigint;
  if (typeof v === "string" && /^\d{1,78}$/.test(v)) n = BigInt(v);
  else if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) n = BigInt(v);
  else throw new BadRequest(`${name} must be a non-negative integer`);
  if (n >= 1n << BigInt(bits)) throw new BadRequest(`${name} is too large`);
  return n;
};

export const parseAddress = (v: unknown, name: string): Address => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(v))
    throw new BadRequest(`${name} must be an address`);
  return v.toLowerCase() as Address;
};

const bool = (v: unknown, name: string): boolean => {
  if (typeof v !== "boolean") throw new BadRequest(`${name} must be true or false`);
  return v;
};

export const parseSignature = (v: unknown): Hex => {
  if (typeof v !== "string" || !/^0x([0-9a-fA-F]{2}){1,8192}$/.test(v))
    throw new BadRequest("signature must be hex");
  return v as Hex;
};

export function parseOrderIntent(raw: unknown): OrderIntent {
  const o = rec(raw),
    orderType = Number(uint(o.orderType, "orderType", 8));
  if (orderType > 3) throw new BadRequest("orderType must be 0, 1, 2 or 3");
  return {
    vault: parseAddress(o.vault, "vault"),
    productId: Number(uint(o.productId, "productId", 32)),
    isBuy: bool(o.isBuy, "isBuy"),
    // int128 on Nado's side, so the top bit must stay clear
    priceX18: uint(o.priceX18, "priceX18", 127),
    amountX18: uint(o.amountX18, "amountX18", 127),
    orderType: orderType as OrderTypeId,
    reduceOnly: bool(o.reduceOnly, "reduceOnly"),
    expiration: uint(o.expiration, "expiration", 53),
    nonce: uint(o.nonce, "nonce", 64),
    deadline: uint(o.deadline, "deadline", 53),
  };
}

const digest = (v: unknown, name: string): Hex => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(v))
    throw new BadRequest(`${name} must be 32 bytes of hex`);
  return v.toLowerCase() as Hex;
};

const signed = (o: Record<string, unknown>): { vault: Address; nonce: bigint; deadline: bigint } => ({
  vault: parseAddress(o.vault, "vault"),
  nonce: uint(o.nonce, "nonce", 64),
  deadline: uint(o.deadline, "deadline", 53),
});

export function parseSession(raw: unknown): TradingSession {
  const o = rec(raw);
  if (o.scope !== SESSION_SCOPE)
    throw new BadRequest("scope must be the text from /v1/config sessions.scope");
  return {
    ...signed(o),
    sessionKey: parseAddress(o.sessionKey, "sessionKey"),
    scope: SESSION_SCOPE,
    expiry: uint(o.expiry, "expiry", 53),
  };
}

export function parseRevoke(raw: unknown): SessionRevoke {
  const o = rec(raw);
  return {
    ...signed(o),
    sessionKey: parseAddress(o.sessionKey, "sessionKey"),
    cancelOrders: bool(o.cancelOrders, "cancelOrders"),
  };
}

export const parseAccess = (raw: unknown): StreamAccess => signed(rec(raw));

export const parseReplace = (raw: unknown): ReplaceIntent => ({
  ...parseOrderIntent(raw),
  replaces: digest(rec(raw).replaces, "replaces"),
});

export function parseClose(raw: unknown): CloseIntent {
  const o = rec(raw);
  return {
    ...signed(o),
    productId: Number(uint(o.productId, "productId", 32)),
    amountX18: uint(o.amountX18, "amountX18", 127),
    slippageBps: Number(uint(o.slippageBps, "slippageBps", 16)),
  };
}

export function parseTrigger(raw: unknown): TriggerIntent {
  const o = rec(raw);
  return {
    ...parseClose(raw),
    isBuy: bool(o.isBuy, "isBuy"),
    triggerPriceX18: uint(o.triggerPriceX18, "triggerPriceX18", 127),
    triggerAbove: bool(o.triggerAbove, "triggerAbove"),
    expiration: uint(o.expiration, "expiration", 53),
  };
}

const small = (v: unknown, name: string, bits: number): number => Number(uint(v, name, bits));

const values = (o: Record<string, unknown>): Values => ({
  triggerPriceX18: uint(o.triggerPriceX18, "triggerPriceX18", 127),
  trailBps: small(o.trailBps, "trailBps", 16),
  trailX18: uint(o.trailX18, "trailX18", 127),
  amountX18: uint(o.amountX18, "amountX18", 127),
  shareBps: small(o.shareBps, "shareBps", 16),
  limitPriceX18: uint(o.limitPriceX18, "limitPriceX18", 127),
  slippageBps: small(o.slippageBps, "slippageBps", 16),
  expiration: uint(o.expiration, "expiration", 53),
  nonce: uint(o.nonce, "nonce", 64),
  deadline: uint(o.deadline, "deadline", 53),
});

export function parseConditional(raw: unknown): ConditionalIntent {
  const o = rec(raw);
  return {
    vault: parseAddress(o.vault, "vault"),
    productId: small(o.productId, "productId", 32),
    isBuy: bool(o.isBuy, "isBuy"),
    reduceOnly: bool(o.reduceOnly, "reduceOnly"),
    triggerAbove: bool(o.triggerAbove, "triggerAbove"),
    attachedTo: digest(o.attachedTo, "attachedTo"),
    ...values(o),
  };
}

export function parseTriggerEdit(raw: unknown): TriggerEdit {
  const o = rec(raw);
  return { vault: parseAddress(o.vault, "vault"), id: digest(o.id, "id"), ...values(o) };
}

export function parseReverse(raw: unknown): ReverseIntent {
  const o = rec(raw);
  return {
    ...signed(o),
    productId: small(o.productId, "productId", 32),
    slippageBps: small(o.slippageBps, "slippageBps", 16),
  };
}

export function parseCloseAll(raw: unknown): CloseAllIntent {
  const o = rec(raw);
  return {
    ...signed(o),
    slippageBps: small(o.slippageBps, "slippageBps", 16),
    cancelOrders: bool(o.cancelOrders, "cancelOrders"),
  };
}

export function parseCancelAll(raw: unknown): CancelAllIntent {
  const o = rec(raw);
  return {
    ...signed(o),
    productId: small(o.productId, "productId", 32),
    triggers: bool(o.triggers, "triggers"),
  };
}

export function parseLadder(raw: unknown): LadderIntent {
  const o = rec(raw),
    orderType = small(o.orderType, "orderType", 8),
    count = small(o.count, "count", 8),
    sizing = small(o.sizing, "sizing", 8);
  if (orderType !== 0 && orderType !== 3) throw new BadRequest("orderType must be 0 or 3");
  if (count < 2 || count > 20) throw new BadRequest("count must be 2 to 20");
  if (sizing > 2) throw new BadRequest("sizing must be 0, 1 or 2");
  return {
    ...signed(o),
    productId: small(o.productId, "productId", 32),
    isBuy: bool(o.isBuy, "isBuy"),
    fromPriceX18: uint(o.fromPriceX18, "fromPriceX18", 127),
    toPriceX18: uint(o.toPriceX18, "toPriceX18", 127),
    count,
    amountX18: uint(o.amountX18, "amountX18", 127),
    sizing,
    orderType,
    expiration: uint(o.expiration, "expiration", 53),
  };
}

export function parseCancelIntent(raw: unknown): CancelIntent {
  const o = rec(raw);
  if (!Array.isArray(o.digests) || o.digests.length > 100)
    throw new BadRequest("digests must be a list of at most 100");
  const digests = o.digests.map((d: unknown) => {
    if (typeof d !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(d)) throw new BadRequest("bad digest");
    return d.toLowerCase() as Hex;
  });
  return {
    vault: parseAddress(o.vault, "vault"),
    digests,
    nonce: uint(o.nonce, "nonce", 64),
    deadline: uint(o.deadline, "deadline", 53),
  };
}

export function parseAdminAction(raw: unknown): AdminAction {
  const o = rec(raw);
  if (!ADMIN_ACTIONS.includes(o.action as AdminActionName))
    throw new BadRequest(`action must be one of ${ADMIN_ACTIONS.join(", ")}`);
  if (typeof o.reason !== "string" || o.reason.length > 200)
    throw new BadRequest("reason must be a string of at most 200 characters");
  return {
    action: o.action as AdminActionName,
    vault: parseAddress(o.vault, "vault"),
    reason: o.reason,
    nonce: uint(o.nonce, "nonce", 64),
    deadline: uint(o.deadline, "deadline", 53),
  };
}

export function parseXLink(raw: unknown): XLink {
  const o = rec(raw),
    handle = parseHandle(o.handle);
  if (handle === null || handle !== o.handle) throw new BadRequest("handle must be as in the challenge");
  return {
    trader: parseAddress(o.trader, "trader"),
    handle,
    nonce: uint(o.nonce, "nonce", 64),
    expiry: uint(o.expiry, "expiry", 53),
  };
}

export function parseTraderAdminAction(raw: unknown): TraderAdminAction {
  const o = rec(raw),
    text = (k: "params" | "reason", max: number): string => {
      const v = o[k];
      if (typeof v !== "string" || v.length > max)
        throw new BadRequest(`${k} must be a string of at most ${max} characters`);
      return v;
    };
  const action = TRADER_ACTIONS.find((x) => x === o.action),
    trader = parseAddress(o.trader, "trader"),
    reason = text("reason", 200),
    params = text("params", 1000);
  if (!action) throw new BadRequest(`action must be one of ${TRADER_ACTIONS.join(", ")}`);
  const whole = action === "set_rules" || action === "reset_rules" || action === "read_log",
    zero = /^0x0{40}$/.test(trader);
  if (whole !== zero)
    throw new BadRequest(
      whole ? `${action} concerns nobody in particular; use the zero address` : "trader must be a wallet",
    );
  if (action !== "set_rules" && params) throw new BadRequest("params is only for set_rules");
  if (action !== "read_log" && !reason.trim()) throw new BadRequest("a reason is required");
  return {
    action,
    trader,
    params,
    reason,
    nonce: uint(o.nonce, "nonce", 64),
    deadline: uint(o.deadline, "deadline", 53),
  };
}

export const toRequest = (i: OrderIntent): OrderRequest => ({
  productId: i.productId,
  isBuy: i.isBuy,
  priceX18: i.priceX18,
  amountX18: i.amountX18,
  orderType: i.orderType,
  reduceOnly: i.reduceOnly,
  expirationSec: Number(i.expiration),
});
