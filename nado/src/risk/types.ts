import type { AssetClass } from "./hours.ts";

export const OrderType = { LIMIT: 0, IOC: 1, FOK: 2, POST_ONLY: 3 } as const;
export type OrderTypeId = 0 | 1 | 2 | 3;

export type Level = readonly [priceX18: bigint, sizeX18: bigint];
export interface Book { bids: Level[]; asks: Level[]; timeMs: number }

export interface Market {
  productId: number;
  symbol: string;
  type: "perp" | "spot";
  /** live | reduce_only | post_only | not_tradable | soft_reduce_only */
  tradingStatus: string;
  isolatedOnly: boolean;
  assetClass: AssetClass;
  /** Nado's own flag, null for most markets. */
  venueSessionOpen: boolean | null;
  priceIncrementX18: bigint;
  sizeIncrementX18: bigint;
  minNotionalX18: bigint;
  takerFeeX18: bigint;
  longWeightMaintX18: bigint;
  shortWeightMaintX18: bigint;
  oracleX18: bigint;
  oracleTimeMs: number;
  volume24hX18: bigint;
  /** One side only, USD. Nado's figure sums longs and shorts. */
  openInterestX18: bigint;
  /** Fraction per 24h; positive = longs pay. */
  fundingRate24h: number;
  /** Largest recent move of the oracle between two looks at it, bps. Missing when there is no history yet. */
  moveBps?: number;
  /** Trades less than `smallVolumeX18` on a usual day. Anything but `false` counts as small: not known is no reason to trust it. */
  small?: boolean;
  /** Median of the last seven whole days, USD. Null or missing: not known. */
  volumeDayX18?: bigint | null;
}

export interface Position { productId: number; amountX18: bigint; vQuoteX18: bigint }
/**
 * `amountX18` is the unfilled part, signed. `resting`: can sit on the book, as opposed to an IOC or FOK whose fills are not confirmed yet.
 * `refX18`: the reference price its cost was measured from when it was sent; null when unknown.
 */
export interface OpenOrder { digest: string; productId: number; amountX18: bigint; priceX18: bigint; reduceOnly: boolean; resting: boolean; refX18: bigint | null; /** Ours, sent, but not on the book at Nado (any more); listed until its fills are known. */ local?: true; /** Of those: Nado has said that it is no longer on the book, so nothing can trade against it. Its share of the budgets stays reserved. */ gone?: boolean }

export interface Account {
  timeMs: number;
  equityX18: bigint;
  maintHealthX18: bigint;
  initHealthX18: bigint;
  /** USDT0 that can leave now without borrowing. */
  withdrawableX18: bigint;
  positions: Position[];
  /** Other tokens than USDT0 in the account: nobody trades them, but anyone can send them. */
  spot?: { productId: number; amountX18: bigint }[];
  openOrders: OpenOrder[];
  hasIsolated: boolean;
}
