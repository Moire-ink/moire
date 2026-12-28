import type { AssetClass } from "./hours.ts";

export const OrderType = { LIMIT: 0, IOC: 1, FOK: 2, POST_ONLY: 3 } as const;
export type OrderTypeId = 0 | 1 | 2 | 3;

export type Level = readonly [priceX18: bigint, sizeX18: bigint];

export interface Book {
  bids: Level[];
  asks: Level[];
  timeMs: number;
}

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
  /**
   * Trades less than `smallVolumeX18` on a usual day, see volumes.ts. Anything but `false` counts as small:
   * not known is no reason to trust it.
   */
  small?: boolean;
  /** Median of the last seven whole days, USD. Null or missing: not known. */
  volumeDayX18?: bigint | null;
}

export interface Position {
  productId: number;
  amountX18: bigint;
  vQuoteX18: bigint;
}

/**
 * `amountX18` is the unfilled part, signed. `resting`: can sit on the book, as opposed to an IOC or FOK whose
 * fills are not confirmed yet. `refX18`: the reference price its cost was measured from when it was sent;
 * null when unknown.
 */
export interface OpenOrder {
  digest: string;
  productId: number;
  amountX18: bigint;
  priceX18: bigint;
  reduceOnly: boolean;
  resting: boolean;
  refX18: bigint | null;
  /** Ours, sent, but not on the book at Nado (any more); listed until its fills are known. */
  local?: true;
  /**
   * Of those: Nado has said that it is no longer on the book, so nothing can trade against it. Its share of
   * the budgets stays reserved.
   */
  gone?: boolean;
}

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

export interface VaultState {
  status: "Setup" | "Active" | "Closing" | "Closed";
  maxLeverageX100: number;
  maxDrawdownBps: number;
  /** Always spelled out, also for a vault with all markets. Empty: none. */
  allowedProducts: number[];
  /**
   * Due soon: redemptions that can no longer be cancelled, minus cash the vault contract already holds.
   * Margin is freed for this.
   */
  owedX18: bigint;
  /**
   * The same for every open request, cancellable ones included. Only limits new risk: requesting and
   * cancelling must not force sales.
   */
  requestedX18: bigint;
  /**
   * The vault has just sent a withdrawal, and whether Nado has taken it from the account is not known yet:
   * nothing is closed for `owedX18` until it is.
   */
  sending?: boolean;
}

export interface History {
  costUsed24hX18: bigint;
  costUsed7dX18: bigint;
  costUsed30dX18: bigint;
  turnover24hX18: bigint;
  ordersLastMinute: number;
  ordersLast24h: number;
  /**
   * Funding paid within 24h: by all products together less what others earned, or by the one that paid most,
   * whichever is more.
   */
  fundingPaid24hX18: bigint;
  /** Drop of the performance index from its highest point in the last 24h. */
  dailyLossBps: number;
  /** Drop of the share price from its high-water mark. */
  drawdownBps: number;
  /**
   * Markets in which something the relay holds may still open a position: standing orders between two lives,
   * stop entries that have not fired.
   */
  waiting?: readonly number[];
  /** The same with their sizes, signed: what no order at Nado stands for yet. */
  pending?: readonly Pending[];
  /**
   * Only with `thinMarkets`: markets this vault opened positions in while they were thin, and what it has
   * lost there.
   */
  thin?: {
    products: ReadonlySet<number>;
    /** Null: not known now, which refuses new positions there. */
    loss: readonly [day: bigint, week: bigint, month: bigint] | null;
  };
}

export const mayTrade = (v: { allowedProducts: readonly number[] }, productId: number): boolean =>
  v.allowedProducts.includes(productId);

export interface Pending {
  /** Of the standing order or the stop entry. */
  id: string;
  productId: number;
  amountX18: bigint;
  priceX18: bigint;
}

export interface Controls {
  killSwitch: boolean;
  adminHalt: boolean;
  counterpartyFlag: boolean;
  unexpectedSigner: boolean;
  /** Fills or orders seen on Nado that the relay did not create. */
  foreignActivity: boolean;
  /** Nado's archive does not answer: fills and price times are unknown. */
  archiveDown: boolean;
  /** The position on Nado is not explained by the fills we know, or the archive is behind. */
  fillsUnconfirmed: boolean;
  /** Settlements keep being refused while exits wait. */
  settleFailing: boolean;
  /**
   * The keeper has not looked at this vault for longer than it should, or its last pass failed: nobody would
   * pull orders or stop the vault. Bars new risk only; it is no reason to pull what rests, as the keeper
   * itself is the one who pulls.
   */
  keeperLate?: boolean;
}

export type Mode = "normal" | "reduce_only" | "halted";

export interface Reason {
  code: string;
  message: string;
}

export interface ModeResult {
  mode: Mode;
  reasons: Reason[];
}

export interface OrderRequest {
  productId: number;
  isBuy: boolean;
  priceX18: bigint;
  /** Unsigned. */
  amountX18: bigint;
  orderType: OrderTypeId;
  reduceOnly: boolean;
  expirationSec: number;
}

export interface RiskContext {
  nowMs: number;
  vault: VaultState;
  account: Account;
  /** The order's market plus every market with a position or open order. */
  markets: Map<number, Market>;
  book: Book | null;
  history: History;
  controls: Controls;
}

export interface Metrics {
  referencePriceX18: bigint | null;
  worstCaseCostX18: bigint | null;
  expectedAvgPriceX18: bigint | null;
  leverageAfterX100: number | null;
  orderNotionalX18: bigint | null;
  depthX18: bigint | null;
  /** The market passed only by the rules for thin markets. */
  thin?: boolean;
}

export interface Decision {
  ok: boolean;
  mode: Mode;
  violations: Reason[];
  metrics: Metrics;
}
