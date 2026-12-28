/**
 * What the trading screen asks besides orders: how to close, and what could be sent now. Pure; the risk
 * engine is the only judge.
 */
import type { Context } from "./service.ts";
import {
  bookMid,
  effectiveEquity,
  evaluateOrder,
  marketProblems,
  portfolioExposure,
  referencePrice,
  restAllowanceBps,
  sizeLimit,
  withoutOwn,
  type SizeLimit,
} from "./risk/engine.ts";
import { leverageLimit, type Limits } from "./risk/limits.ts";
import { OrderType, type Book, type Market, type OrderRequest, type Reason } from "./risk/types.ts";
import { abs, applyBps, max, min, mul, pos, ratioBps } from "./units.ts";

const CLOSE_TTL_SEC = 60;

/** To the vault's side of the price step, so that rounding never makes a price worse than asked for. */
const roundPrice = (isBuy: boolean, p: bigint, step: bigint): bigint =>
  step <= 0n ? p : isBuy ? p - (p % step) : p % step === 0n ? p : p - (p % step) + step;

const roundSize = (a: bigint, step: bigint): bigint => (step <= 0n ? a : a - (a % step));

const reference = (ctx: Context, book: Book, m: Market, isBuy: boolean): bigint =>
  referencePrice(
    isBuy,
    m.oracleX18,
    bookMid(
      withoutOwn(
        book,
        ctx.account.openOrders.filter((o) => o.productId === m.productId),
      ),
    ),
  );

/**
 * The reduce-only IOC order that closes `amount` of a position (null: all of it), at most `bps` worse than
 * the reference. Null when there is nothing to close.
 */
export function closeRequest(
  ctx: Context,
  book: Book,
  productId: number,
  amount: bigint | null,
  bps: number,
): OrderRequest | null {
  const p = ctx.account.positions.find((x) => x.productId === productId)?.amountX18 ?? 0n,
    m = ctx.markets.get(productId);
  if (p === 0n || !m) return null;
  const isBuy = p < 0n,
    size = roundSize(amount === null ? abs(p) : min(amount, abs(p)), m.sizeIncrementX18),
    ref = reference(ctx, book, m, isBuy),
    d = applyBps(ref, bps);
  if (size === 0n) return null;
  return {
    productId,
    isBuy,
    amountX18: size,
    priceX18: roundPrice(isBuy, isBuy ? ref + d : ref - d, m.priceIncrementX18),
    orderType: OrderType.IOC,
    reduceOnly: true,
    expirationSec: Math.floor(ctx.nowMs / 1000) + CLOSE_TTL_SEC,
  };
}

/**
 * What a stop entry sends when it fires: at the market within its slippage, or resting at its limit, or
 * closer to the market where the band ends.
 */
export function entryRequest(
  ctx: Context,
  book: Book,
  m: Market,
  t: {
    productId: number;
    isBuy: boolean;
    amountX18: bigint;
    limitX18: bigint;
    slippageBps: number;
    expiration: number;
  },
  l: Limits,
): OrderRequest {
  const now = Math.floor(ctx.nowMs / 1000),
    ref = reference(ctx, book, m, t.isBuy),
    rests = t.limitX18 > 0n,
    d = applyBps(ref, rests ? l.makerBandBps : t.slippageBps),
    edge = roundPrice(t.isBuy, t.isBuy ? ref + d : ref - d, m.priceIncrementX18);
  return {
    productId: t.productId,
    isBuy: t.isBuy,
    amountX18: t.amountX18,
    priceX18: rests ? (t.isBuy ? min(t.limitX18, edge) : max(t.limitX18, edge)) : edge,
    orderType: rests ? OrderType.LIMIT : OrderType.IOC,
    reduceOnly: false,
    expirationSec: rests ? Math.max(t.expiration, now + l.minOrderTtlSec) : now + CLOSE_TTL_SEC,
  };
}

/**
 * Closes the position and opens the same one on the other side: one ordinary IOC of twice its size, so that
 * every rule for a new position applies.
 */
export function reverseRequest(
  ctx: Context,
  book: Book,
  productId: number,
  bps: number,
): OrderRequest | null {
  const c = closeRequest(ctx, book, productId, null, bps);
  return c && { ...c, amountX18: 2n * c.amountX18, reduceOnly: false };
}

/** Evenly spaced prices, sizes that add up to the total. Null when a step would be too small. */
export function ladderRequests(
  i: {
    productId: number;
    isBuy: boolean;
    fromPriceX18: bigint;
    toPriceX18: bigint;
    count: number;
    amountX18: bigint;
    sizing: number;
    orderType: number;
    expiration: bigint;
  },
  m: Market,
): OrderRequest[] | null {
  const n = i.count,
    weight = (k: number): bigint => (i.sizing === 1 ? BigInt(k + 1) : i.sizing === 2 ? BigInt(n - k) : 1n),
    all = Array.from({ length: n }, (_, k) => weight(k)).reduce((t, w) => t + w, 0n);
  const sizes = Array.from({ length: n }, (_, k) =>
      roundSize((i.amountX18 * weight(k)) / all, m.sizeIncrementX18),
    ),
    rest = i.amountX18 - sizes.reduce((t, x) => t + x, 0n);
  sizes[i.sizing === 2 ? 0 : n - 1]! += rest;
  const out = sizes.map(
    (amountX18, k): OrderRequest => ({
      productId: i.productId,
      isBuy: i.isBuy,
      amountX18,
      priceX18: roundPrice(
        i.isBuy,
        i.fromPriceX18 + ((i.toPriceX18 - i.fromPriceX18) * BigInt(k)) / BigInt(n - 1),
        m.priceIncrementX18,
      ),
      orderType: i.orderType as OrderRequest["orderType"],
      reduceOnly: false,
      expirationSec: Number(i.expiration),
    }),
  );
  return out.some((o) => o.amountX18 <= 0n || o.priceX18 <= 0n) ||
    new Set(out.map((o) => o.priceX18)).size < n
    ? null
    : out;
}

export interface Largest {
  priceX18: bigint;
  maxAmountX18: bigint;
  limitedBy: string[];
}

/**
 * The largest size the engine lets through at this price, by trying. Every rule about size gets stricter as
 * it grows.
 */
function largest(
  ctx: Context,
  book: Book,
  m: Market,
  o: Omit<OrderRequest, "amountX18">,
  top: bigint,
  l: Limits,
): Largest {
  const step = m.sizeIncrementX18 > 0n ? m.sizeIncrementX18 : 1n;
  const no = (n: bigint): string[] =>
    [
      ...new Set(
        evaluateOrder({ ...o, amountX18: n * step }, { ...ctx, book }, l).violations.map((v) => v.code),
      ),
    ].filter((c) => c !== "BELOW_MIN_NOTIONAL");
  const none = (limitedBy: string[]): Largest => ({ priceX18: o.priceX18, maxAmountX18: 0n, limitedBy });
  let lo = 1n,
    hi = top / step + 2n,
    why = no(1n);
  if (why.length) return none(why);
  why = no(hi);
  if (!why.length) return { priceX18: o.priceX18, maxAmountX18: hi * step, limitedBy: [] };
  while (hi - lo > 1n) {
    const n = (lo + hi) / 2n,
      x = no(n);
    if (x.length) {
      hi = n;
      why = x;
    } else lo = n;
  }
  // Closing may be as small as it likes.
  if (!o.reduceOnly && mul(lo * step, o.priceX18) < m.minNotionalX18)
    return none([...why, "BELOW_MIN_NOTIONAL"]);
  return { priceX18: o.priceX18, maxAmountX18: lo * step, limitedBy: why };
}

export interface MarketAllowance {
  productId: number;
  symbol: string;
  reasons: Reason[];
  oraclePriceX18: bigint;
  positionX18: bigint;
  buy: Side;
  sell: Side;
  reduce: ({ isBuy: boolean } & Largest) | null;
  fundingBpsPerDay: { ifLong: number; ifShort: number; limit: number };
  sizeLimit: SizeLimit;
}

/**
 * `limit`: a resting order right at the reference. `away`: one so far on the good side of it that a sudden
 * move cannot make its price a bad one; it uses none of the budgets for bad prices.
 */
interface Side {
  referencePriceX18: bigint;
  worstTakerPriceX18: bigint;
  worstMakerPriceX18: bigint;
  market: Largest;
  limit: Largest;
  away: Largest;
}

export function allowance(
  ctx: Context,
  book: Book,
  productId: number,
  slippageBps: number,
  l: Limits,
): MarketAllowance | null {
  const m = ctx.markets.get(productId);
  if (!m || m.oracleX18 <= 0n) return null;
  const position = ctx.account.positions.find((x) => x.productId === productId)?.amountX18 ?? 0n,
    eq = effectiveEquity(ctx),
    expirationSec = Math.floor(ctx.nowMs / 1000) + CLOSE_TTL_SEC,
    bps = Math.min(slippageBps, l.takerBandBps);
  // Nothing beyond this can pass: twice what leverage allows, plus turning the position round.
  const top =
    (2n *
      (((eq * BigInt(Math.max(1, Math.floor(leverageLimit(ctx.vault.maxLeverageX100, l))))) / 100n) *
        10n ** 18n)) /
      m.oracleX18 +
    2n * abs(position);
  const side = (isBuy: boolean): Side => {
    const ref = reference(ctx, book, m, isBuy),
      worse = (x: number): bigint =>
        roundPrice(isBuy, isBuy ? ref + applyBps(ref, x) : ref - applyBps(ref, x), m.priceIncrementX18),
      base = { productId, isBuy, reduceOnly: false, expirationSec };
    return {
      referencePriceX18: ref,
      worstTakerPriceX18: worse(l.takerBandBps),
      worstMakerPriceX18: worse(l.makerBandBps),
      market: largest(ctx, book, m, { ...base, priceX18: worse(bps), orderType: OrderType.IOC }, top, l),
      limit: largest(ctx, book, m, { ...base, priceX18: worse(0), orderType: OrderType.LIMIT }, top, l),
      away: largest(
        ctx,
        book,
        m,
        { ...base, priceX18: worse(-restAllowanceBps(m, l)), orderType: OrderType.LIMIT },
        top,
        l,
      ),
    };
  };
  const close = closeRequest(ctx, book, productId, null, bps);
  const day = (dir: number): number =>
    Math.round((eq > 0n ? ratioBps(mul(abs(position), m.oracleX18), eq) : 0) * m.fundingRate24h * dir * 100) /
    100;
  return {
    productId,
    symbol: m.symbol,
    reasons: marketProblems(m, book, ctx.nowMs, l),
    oraclePriceX18: m.oracleX18,
    positionX18: position,
    buy: side(true),
    sell: side(false),
    reduce: close && { isBuy: close.isBuy, ...largest(ctx, book, m, close, abs(position), l) },
    fundingBpsPerDay: { ifLong: day(1), ifShort: day(-1), limit: l.maxFundingCostDayBps },
    sizeLimit: sizeLimit(
      ctx,
      m,
      withoutOwn(
        book,
        ctx.account.openOrders.filter((o) => o.productId === productId),
      ),
      l,
    ),
  };
}

/** The account in the few figures a header shows. */
export function accountView(ctx: Context, l: Limits) {
  const a = ctx.account,
    eq = effectiveEquity(ctx),
    exp = portfolioExposure(a, ctx.markets, null);
  return {
    equityX18: a.equityX18,
    effectiveEquityX18: eq,
    freeMarginX18: pos(a.initHealthX18),
    leverageX100: eq > 0n ? Math.round(ratioBps(exp.notional, eq) / 100) : null,
    maxLeverageX100: leverageLimit(ctx.vault.maxLeverageX100, l),
    marginUsageBps:
      a.equityX18 > 0n ? Math.round(ratioBps(a.equityX18 - a.maintHealthX18, a.equityX18)) : null,
    maxMarginUsageBps: l.maxMarginUsageBps,
    updatedAt: Math.floor(a.timeMs / 1000),
  };
}
