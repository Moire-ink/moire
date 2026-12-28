import { DEFAULT_LIMITS, type Limits } from "../src/risk/limits.ts";
import {
  OrderType,
  type Account,
  type Book,
  type History,
  type Level,
  type Market,
  type OpenOrder,
  type OrderRequest,
  type RiskContext,
} from "../src/risk/types.ts";
import { usd } from "../src/units.ts";

/** Tuesday 2026-12-15 11:00 New York: every session is open. */
export const NOW = Date.UTC(2026, 11, 15, 16, 0, 0);
export const L: Limits = { ...DEFAULT_LIMITS };

/** With the three limits that are off by default. */
export const STRICT: Limits = {
  ...L,
  platformMaxLeverageX100: 500,
  turnover24hX100: 2000,
  maxDailyLossBps: 800,
};

export const x = usd;

export const market = (over: Partial<Market> = {}): Market => ({
  productId: 2,
  symbol: "BTC-PERP",
  type: "perp",
  tradingStatus: "live",
  isolatedOnly: false,
  assetClass: "crypto",
  venueSessionOpen: null,
  priceIncrementX18: x(0.01),
  sizeIncrementX18: x(0.001),
  minNotionalX18: x(100),
  takerFeeX18: x(0.00035),
  longWeightMaintX18: x(0.97),
  shortWeightMaintX18: x(1.03),
  oracleX18: x(1000),
  oracleTimeMs: NOW - 2000,
  volume24hX18: x(50_000_000),
  openInterestX18: x(5_000_000),
  fundingRate24h: 0.0001,
  // Every day like the last 24 hours.
  small: (over.volume24hX18 ?? x(50_000_000)) < x(2_000_000),
  ...over,
});

/** Symmetric book around `mid`: levels at 1, 5, 10, 20, 30, 80 bps, each worth `usdPerLevel`. */
export const book = (mid = 1000, usdPerLevel = 200_000, over: Partial<Book> = {}): Book => {
  const side = (s: 1 | -1): Level[] =>
    [1, 5, 10, 20, 30, 80].map((b) => {
      const p = mid * (1 + (s * b) / 10_000);
      return [x(p), x(usdPerLevel / p)] as const;
    });
  return { bids: side(-1), asks: side(1), timeMs: NOW - 500, ...over };
};

type Loose = Omit<OpenOrder, "resting" | "refX18"> & Partial<OpenOrder>;
/** An order on the book, unless said otherwise. */
export const open = (o: Loose): OpenOrder => ({ resting: true, refX18: null, ...o });
export type AccountOver = Partial<Omit<Account, "openOrders">> & { openOrders?: Loose[] };

export const account = ({ openOrders = [], ...over }: AccountOver = {}): Account => ({
  timeMs: NOW - 200,
  equityX18: x(20_000),
  maintHealthX18: x(20_000),
  initHealthX18: x(20_000),
  withdrawableX18: x(20_000),
  positions: [],
  openOrders: openOrders.map(open),
  hasIsolated: false,
  ...over,
});

export const history = (over: Partial<History> = {}): History => ({
  costUsed24hX18: 0n,
  costUsed7dX18: 0n,
  costUsed30dX18: 0n,
  turnover24hX18: 0n,
  ordersLastMinute: 0,
  ordersLast24h: 0,
  fundingPaid24hX18: 0n,
  dailyLossBps: 0,
  drawdownBps: 0,
  ...over,
});

export interface CtxOver {
  market?: Partial<Market>;
  markets?: Market[];
  book?: Book | null;
  account?: AccountOver;
  history?: Partial<History>;
  vault?: Partial<RiskContext["vault"]>;
  controls?: Partial<RiskContext["controls"]>;
  nowMs?: number;
}

export const ctx = (o: CtxOver = {}): RiskContext => ({
  nowMs: o.nowMs ?? NOW,
  vault: {
    status: "Active",
    maxLeverageX100: 300,
    maxDrawdownBps: 3000,
    allowedProducts: [2],
    owedX18: 0n,
    requestedX18: 0n,
    ...o.vault,
  },
  account: account(o.account),
  markets: new Map((o.markets ?? [market(o.market)]).map((m) => [m.productId, m])),
  book: o.book === undefined ? book() : o.book,
  history: history(o.history),
  controls: {
    killSwitch: false,
    adminHalt: false,
    counterpartyFlag: false,
    unexpectedSigner: false,
    foreignActivity: false,
    archiveDown: false,
    fillsUnconfirmed: false,
    settleFailing: false,
    ...o.controls,
  },
});

/** A sane IOC buy of $10,000 at 5 bps over the oracle. */
export const order = (over: Partial<OrderRequest> = {}): OrderRequest => ({
  productId: 2,
  isBuy: true,
  priceX18: x(1000.5),
  amountX18: x(10),
  orderType: OrderType.IOC,
  reduceOnly: false,
  expirationSec: NOW / 1000 + 60,
  ...over,
});
