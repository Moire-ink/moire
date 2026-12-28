/**
 * The risk engine. Pure: no clock, no network, no database. Everything it needs arrives in RiskContext.
 *
 * The attack it exists for: a trader makes the vault trade with the trader's own second account at a price
 * that favours the second account. Per trade the loss is |price - fair| * size. So the engine bounds the
 * price (bands), the size (depth, open interest, leverage) and, most importantly, the running total (cost
 * budgets). The budget charges resting and in-flight orders at their worst allowed price BEFORE they are
 * sent, so it holds no matter how many accounts the attacker uses or how the trades are split.
 *
 * Bands and costs are measured from the same reference: the less favourable of oracle and book mid.
 */
import { abs, applyBps, div, max, min, mul, ONE, pos, ratioBps, roundDown, roundUp, show } from "../units.ts";
import { sessionOpen } from "./hours.ts";
import { leverageLimit, type Limits } from "./limits.ts";
import {
  OrderType,
  type Account,
  type Book,
  type Decision,
  type Level,
  type Market,
  type Metrics,
  type ModeResult,
  mayTrade,
  type OpenOrder,
  type OrderRequest,
  type Reason,
  type RiskContext,
} from "./types.ts";

const r = (code: string, message: string): Reason => ({ code, message });

export const bookMid = (b: Book | null): bigint | null => {
  const bid = b?.bids[0]?.[0],
    ask = b?.asks[0]?.[0];
  return bid !== undefined && ask !== undefined && bid > 0n && ask > 0n ? (bid + ask) / 2n : null;
};

/**
 * The less favourable of oracle and mid for the vault: lowest for buys, highest for sells. Moving the mid can
 * only tighten it.
 */
export function referencePrice(isBuy: boolean, oracle: bigint, mid: bigint | null): bigint {
  if (mid === null) return oracle;
  return isBuy ? min(oracle, mid) : max(oracle, mid);
}

/** Value given away against `ref` if `size` trades at `price`. Never negative. */
export function priceCost(isBuy: boolean, price: bigint, ref: bigint, size: bigint): bigint {
  return pos(mul(isBuy ? price - ref : ref - price, abs(size)));
}

/** How far the price may move against a resting order before we can pull it. */
export const restAllowanceBps = (m: Market, l: Limits): number =>
  Math.min(l.restAllowanceMaxBps, Math.max(l.restAllowanceMinBps, m.moveBps ?? 2 * l.restAllowanceMinBps));

/** The reference after such a move. */
const movedAgainst = (isBuy: boolean, ref: bigint, m: Market, l: Limits): bigint => {
  const d = applyBps(ref, restAllowanceBps(m, l));
  return isBuy ? ref - d : ref + d;
};

export function depthWithin(levels: readonly Level[], isAsk: boolean, limit: bigint): bigint {
  let total = 0n;
  for (const [p, s] of levels) {
    if (isAsk ? p > limit : p < limit) break;
    total += mul(p, s);
  }
  return total;
}

/** Remove the vault's own resting orders, so it cannot lend itself depth. */
export function withoutOwn(book: Book, own: readonly OpenOrder[]): Book {
  const strip = (levels: Level[], sign: 1n | -1n): Level[] =>
    levels
      .map(
        ([p, s]): Level => [
          p,
          pos(
            s -
              own
                .filter((o) => o.priceX18 === p && o.amountX18 * sign > 0n)
                .reduce((t, o) => t + abs(o.amountX18), 0n),
          ),
        ],
      )
      .filter(([, s]) => s > 0n);
  return { ...book, bids: strip(book.bids, 1n), asks: strip(book.asks, -1n) };
}

/** The opposite: a book as it would look with these orders in it. */
export function withOwn(book: Book, own: readonly OpenOrder[]): Book {
  const put = (levels: Level[], isBuy: boolean): Level[] => {
    const m = new Map(levels);
    for (const o of own)
      if (o.amountX18 > 0n === isBuy) m.set(o.priceX18, (m.get(o.priceX18) ?? 0n) + abs(o.amountX18));
    return [...m].sort((a, b) => (a[0] < b[0] === isBuy ? 1 : -1));
  };
  return own.length ? { ...book, bids: put(book.bids, true), asks: put(book.asks, false) } : book;
}

export function simulateTake(
  levels: readonly Level[],
  isBuy: boolean,
  limit: bigint,
  size: bigint,
): { filled: bigint; avg: bigint | null } {
  let left = size,
    quote = 0n;
  for (const [p, s] of levels) {
    if (left === 0n || (isBuy ? p > limit : p < limit)) break;
    const q = min(left, s);
    quote += mul(p, q);
    left -= q;
  }
  const filled = size - left;
  return { filled, avg: filled > 0n ? div(quote, filled) : null };
}

/** Largest position each way if every resting order on one side fills and none on the other. */
export function worstExposure(
  position: bigint,
  orders: readonly { amountX18: bigint; reduceOnly?: boolean }[],
): { long: bigint; short: bigint; abs: bigint } {
  let long = position,
    short = position;
  for (const o of orders) {
    if (o.reduceOnly) continue;
    if (o.amountX18 > 0n) long += o.amountX18;
    else short += o.amountX18;
  }
  return { long, short, abs: max(abs(long), abs(short)) };
}

function maintRate(m: Market, isLong: boolean): bigint {
  return isLong ? ONE - m.longWeightMaintX18 : m.shortWeightMaintX18 - ONE;
}

export interface Exposure {
  notional: bigint;
  maintMargin: bigint;
  missing: number[];
}

export function portfolioExposure(
  account: Account,
  markets: Map<number, Market>,
  extra: OpenOrder | null,
): Exposure {
  const orders = extra ? [...account.openOrders, extra] : account.openOrders;
  const ids = new Set([
    ...account.positions.filter((p) => p.amountX18 !== 0n).map((p) => p.productId),
    ...orders.map((o) => o.productId),
  ]);
  const out: Exposure = { notional: 0n, maintMargin: 0n, missing: [] };
  for (const id of ids) {
    const m = markets.get(id);
    if (!m || m.oracleX18 <= 0n) {
      out.missing.push(id);
      continue;
    }
    const position = account.positions.find((p) => p.productId === id)?.amountX18 ?? 0n;
    const w = worstExposure(
      position,
      orders.filter((o) => o.productId === id),
    );
    out.notional += mul(w.abs, m.oracleX18);
    out.maintMargin += max(
      w.long > 0n ? mul(mul(w.long, m.oracleX18), maintRate(m, true)) : 0n,
      w.short < 0n ? mul(mul(-w.short, m.oracleX18), maintRate(m, false)) : 0n,
      w.long < 0n ? mul(mul(-w.long, m.oracleX18), maintRate(m, false)) : 0n,
      w.short > 0n ? mul(mul(w.short, m.oracleX18), maintRate(m, true)) : 0n,
    );
  }
  return out;
}

/**
 * Worst-case cost of orders already sent. Resting ones: at today's price after a sudden move. Unconfirmed IOC
 * and FOK: as when they were sent.
 */
export function reservedCost(
  orders: readonly OpenOrder[],
  markets: Map<number, Market>,
  l: Limits,
  mids: ReadonlyMap<number, bigint | null> = new Map(),
): bigint {
  let t = 0n;
  for (const o of orders) {
    const m = markets.get(o.productId),
      isBuy = o.amountX18 > 0n;
    if (!o.resting && o.refX18 !== null) {
      t += priceCost(isBuy, o.priceX18, o.refX18, o.amountX18);
      continue;
    }
    if (!m) continue;
    const ref = referencePrice(isBuy, m.oracleX18, mids.get(o.productId) ?? null);
    t += priceCost(isBuy, o.priceX18, o.resting ? movedAgainst(isBuy, ref, m, l) : ref, o.amountX18);
  }
  return t;
}

/**
 * The product whose funding costs the vault most per day at the current rate, bps of equity, and what all
 * positions cost together, less what others earn. Null when nothing is paid.
 */
export function worstFunding(
  ctx: Pick<RiskContext, "account" | "markets" | "vault">,
): { productId: number; perDayBps: number; totalPerDayBps: number } | null {
  let out: { productId: number; perDayBps: number } | null = null,
    total = 0;
  const eq = effectiveEquity(ctx);
  for (const p of ctx.account.positions) {
    const m = ctx.markets.get(p.productId),
      pays = m ? (p.amountX18 > 0n ? m.fundingRate24h : -m.fundingRate24h) : 0;
    if (!m || p.amountX18 === 0n) continue;
    // Everything may be owed to leavers while the vault closes; the rate then says nothing new.
    const perDayBps = eq > 0n ? ratioBps(mul(abs(p.amountX18), m.oracleX18), eq) * pays : 0;
    total += perDayBps;
    if (pays <= 0) continue;
    if (!out || perDayBps > out.perDayBps) out = { productId: p.productId, perDayBps };
  }
  return out && { ...out, totalPerDayBps: total };
}

export const effectiveEquity = (ctx: Pick<RiskContext, "account" | "vault">): bigint =>
  pos(ctx.account.equityX18 - max(ctx.vault.owedX18, ctx.vault.requestedX18));

/** What the vault as a whole may do right now, before looking at any particular order. */
export function computeMode(ctx: Omit<RiskContext, "book">, l: Limits): ModeResult {
  const halted: Reason[] = [],
    reduce: Reason[] = [];
  const { controls: c, vault: v, account: a, history: h } = ctx;
  if (c.killSwitch) halted.push(r("KILL_SWITCH", "Trading is stopped on the whole platform"));
  if (c.adminHalt) halted.push(r("ADMIN_HALT", "This vault was halted by the platform"));
  if (c.unexpectedSigner)
    halted.push(r("UNEXPECTED_SIGNER", "Nado lists a signer for this vault that the relay did not create"));
  if (c.counterpartyFlag)
    halted.push(r("COUNTERPARTY", "Suspicious losses to a small group of accounts; needs manual review"));
  if (v.status === "Setup" || v.status === "Closed")
    halted.push(r("VAULT_SETUP", `Vault status is ${v.status}`));

  if (v.status === "Closing") reduce.push(r("VAULT_CLOSING", "The vault is closing"));
  if (c.foreignActivity)
    reduce.push(r("NOT_TRADED_FROM_RELAY", "Orders or fills appeared that the relay did not place"));
  if (a.hasIsolated)
    reduce.push(r("ISOLATED_POSITION", "An isolated position exists; vault accounting cannot see it"));
  if (v.owedX18 > 0n && a.withdrawableX18 < v.owedX18)
    reduce.push(
      r(
        "PENDING_REDEMPTION",
        `Freeing margin for withdrawals: short by $${show(v.owedX18 - a.withdrawableX18)}`,
      ),
    );
  if (l.maxDailyLossBps !== null && h.dailyLossBps >= l.maxDailyLossBps)
    reduce.push(
      r("DAILY_LOSS", `Down ${h.dailyLossBps.toFixed(0)} bps within 24h, limit ${l.maxDailyLossBps}`),
    );
  // Stop adding risk a little before the contract's stop, which moves the vault to Closing for good.
  if (v.maxDrawdownBps > 0 && h.drawdownBps >= v.maxDrawdownBps * 0.9)
    reduce.push(
      r(
        "DRAWDOWN",
        `Drawdown ${h.drawdownBps.toFixed(0)} bps is close to the vault's stop at ${v.maxDrawdownBps}`,
      ),
    );
  const eq = effectiveEquity(ctx);
  if (
    h.costUsed24hX18 >= applyBps(eq, l.costBudget24hBps) ||
    h.costUsed7dX18 >= applyBps(eq, l.costBudget7dBps) ||
    h.costUsed30dX18 >= applyBps(eq, l.costBudget30dBps)
  )
    reduce.push(r("COST_BUDGET", "Execution cost budget is used up"));
  if (c.archiveDown)
    reduce.push(r("DATA_DEGRADED", "Nado's archive is unavailable: fills and price times cannot be checked"));
  if (c.fillsUnconfirmed)
    reduce.push(r("FILLS_UNCONFIRMED", "The position on Nado is not explained by the fills reported so far"));
  if (c.settleFailing)
    reduce.push(r("SETTLE_FAILING", "The vault cannot be settled at the moment; positions are only reduced"));
  // The limit an order must meet when it opens, looked at again for as long as the position is held.
  const funding = worstFunding(ctx);
  if (funding && Math.max(funding.perDayBps, funding.totalPerDayBps) > l.maxFundingCostDayBps)
    reduce.push(
      r(
        "FUNDING_AGAINST",
        `Funding costs more than ${l.maxFundingCostDayBps} bps of equity a day at the current rate`,
      ),
    );
  else if (h.fundingPaid24hX18 > 0n && h.fundingPaid24hX18 >= applyBps(eq, l.maxFundingCostDayBps))
    reduce.push(
      r("FUNDING_PAID", `Funding paid within 24h has reached ${l.maxFundingCostDayBps} bps of equity`),
    );
  if (
    ratioBps(a.equityX18 - a.maintHealthX18, a.equityX18) >= l.deleverageAtMarginUsageBps &&
    a.positions.some((p) => p.amountX18 !== 0n)
  )
    reduce.push(r("MARGIN_HIGH", "Margin usage is too high"));

  if (halted.length) return { mode: "halted", reasons: [...halted, ...reduce] };
  return reduce.length ? { mode: "reduce_only", reasons: reduce } : { mode: "normal", reasons: [] };
}

/**
 * What the positions and orders in all other markets may cost in funding per day, bps of equity: orders as if
 * filled where that costs, positions that earn as they are.
 */
function fundingElsewhere(ctx: RiskContext, productId: number, eq: bigint): number {
  const { positions, openOrders } = ctx.account;
  let t = 0;
  for (const id of new Set([...positions, ...openOrders].map((x) => x.productId))) {
    const m = ctx.markets.get(id);
    if (id === productId || !m || !m.fundingRate24h) continue;
    const position = positions.find((p) => p.productId === id)?.amountX18 ?? 0n,
      w = worstExposure(
        position,
        openOrders.filter((o) => o.productId === id),
      ),
      long = m.fundingRate24h > 0;
    const paying = long ? pos(w.long) : pos(-w.short),
      size = paying > 0n ? paying : long === position > 0n ? 0n : -abs(position);
    t += (Number(mul(size, m.oracleX18)) / Number(eq)) * 10_000 * Math.abs(m.fundingRate24h);
  }
  return t;
}

const THIN: ReadonlySet<string> = new Set([
  "ILLIQUID_VOLUME",
  "ILLIQUID_OI",
  "ILLIQUID_DEPTH",
  "SPREAD_TOO_WIDE",
]);

/** Too small for the ordinary rules, whatever the setting. */
export const thinReasons = (all: readonly Reason[]): Reason[] => all.filter((x) => THIN.has(x.code));

const depths = (b: Book, m: Market, l: Limits): [bids: bigint, asks: bigint] => [
  depthWithin(b.bids, false, m.oracleX18 - applyBps(m.oracleX18, l.takerBandBps)),
  depthWithin(b.asks, true, m.oracleX18 + applyBps(m.oracleX18, l.takerBandBps)),
];

/** Big enough for a small position with `thinMarkets`. Needs both sides of a book. */
function thinEnough(m: Market, book: Book | null, l: Limits): boolean {
  const mid = bookMid(book);
  return (
    book !== null &&
    mid !== null &&
    m.volume24hX18 >= l.thinMinVolume24hX18 &&
    m.openInterestX18 >= l.thinMinOpenInterestX18 &&
    min(...depths(book, m, l)) >= l.thinMinDepthX18 &&
    ratioBps(book.asks[0]![0] - book.bids[0]![0], mid) <= l.thinMaxSpreadBps
  );
}

/** Why new exposure in this market is refused. Independent of any order, also used by GET /v1/markets. */
export function marketProblems(m: Market, book: Book | null, nowMs: number, l: Limits): Reason[] {
  const all = ordinaryProblems(m, book, nowMs, l);
  return l.thinMarkets && thinReasons(all).length && thinEnough(m, book, l)
    ? all.filter((x) => !THIN.has(x.code))
    : all;
}

/** By the rules for liquid markets. */
export function ordinaryProblems(m: Market, book: Book | null, nowMs: number, l: Limits): Reason[] {
  const v: Reason[] = [];
  if (m.type !== "perp") v.push(r("MARKET_NOT_PERP", "Only perpetuals can be traded"));
  if (m.tradingStatus !== "live") v.push(r("MARKET_STATUS", `Nado lists this market as ${m.tradingStatus}`));
  if (m.isolatedOnly) v.push(r("MARKET_ISOLATED_ONLY", "Isolated-only market; vaults use cross margin only"));
  if (m.assetClass === "unsupported")
    v.push(r("MARKET_UNSUPPORTED", "Price source of this market is not approved"));
  else if (!sessionOpen(m.assetClass, nowMs, l.extraClosedDays) || m.venueSessionOpen === false)
    v.push(r("MARKET_CLOSED", "The underlying market is closed; positions can only be reduced"));
  if (m.volume24hX18 < l.minVolume24hX18)
    v.push(
      r("ILLIQUID_VOLUME", `24h volume $${show(m.volume24hX18, 0)} is below $${show(l.minVolume24hX18, 0)}`),
    );
  // One day may be an exception; the usual one counts too. Only told apart where such a market stays open for
  // small positions.
  else if (l.thinMarkets && typeof m.volumeDayX18 === "bigint" && m.volumeDayX18 < l.minVolume24hX18)
    v.push(
      r(
        "ILLIQUID_VOLUME",
        `Usual daily volume $${show(m.volumeDayX18, 0)} is below $${show(l.minVolume24hX18, 0)}`,
      ),
    );
  if (m.openInterestX18 < l.minOpenInterestX18)
    v.push(
      r(
        "ILLIQUID_OI",
        `Open interest $${show(m.openInterestX18, 0)} is below $${show(l.minOpenInterestX18, 0)}`,
      ),
    );
  const mid = bookMid(book);
  if (!book || mid === null) v.push(r("ILLIQUID_DEPTH", "The order book is empty on one side"));
  else {
    const bid = book.bids[0]![0],
      ask = book.asks[0]![0];
    const spread = ratioBps(ask - bid, mid);
    if (ask <= bid) v.push(r("PRICE_DISLOCATED", "The order book is crossed"));
    if (spread > l.maxSpreadBps)
      v.push(r("SPREAD_TOO_WIDE", `Spread ${spread.toFixed(1)} bps, limit ${l.maxSpreadBps}`));
    const gap = ratioBps(abs(mid - m.oracleX18), m.oracleX18);
    if (gap > l.maxDislocationBps)
      v.push(
        r(
          "PRICE_DISLOCATED",
          `Book is ${gap.toFixed(1)} bps away from the oracle, limit ${l.maxDislocationBps}`,
        ),
      );
    const depth = min(
      depthWithin(book.bids, false, m.oracleX18 - applyBps(m.oracleX18, l.takerBandBps)),
      depthWithin(book.asks, true, m.oracleX18 + applyBps(m.oracleX18, l.takerBandBps)),
    );
    if (depth < l.minDepthX18)
      v.push(
        r(
          "ILLIQUID_DEPTH",
          `Only $${show(depth, 0)} within ${l.takerBandBps} bps on the thinner side, need $${show(l.minDepthX18, 0)}`,
        ),
      );
  }
  return v;
}

export type MarketClass = "large" | "small" | "thin";

/**
 * Thin: too small for the ordinary rules right now. Small: open to them, but trades little on a usual day.
 * Without a book depth and spread are not judged.
 */
export function marketClass(m: Market, book: Book | null, nowMs: number, l: Limits): MarketClass {
  const thin = thinReasons(ordinaryProblems(m, book, nowMs, l)).some(
    (x) => book !== null || x.code !== "ILLIQUID_DEPTH",
  );
  return thin ? "thin" : l.smallPositionBps > 0 && m.small !== false ? "small" : "large";
}

type Cap = { limitX18: bigint; bps: number; by: "equity" | "depth" | "volume" | "open_interest" };

/**
 * The most a position may be worth, orders and stop entries that could still add to it included. Null: no
 * limit of this kind.
 */
function positionCap(cls: MarketClass, m: Market, book: Book | null, eq: bigint, l: Limits): Cap | null {
  if (cls === "large" || (cls === "thin" && !l.thinMarkets)) return null;
  const bps = cls === "small" ? l.smallPositionBps : l.thinPositionBps,
    all: Cap[] = [{ limitX18: applyBps(eq, bps), bps, by: "equity" }];
  if (cls === "thin")
    all.push(
      ...(book
        ? [{ limitX18: applyBps(min(...depths(book, m, l)), l.thinDepthShareBps), bps, by: "depth" as const }]
        : []),
      { limitX18: applyBps(m.volume24hX18, l.thinVolumeShareBps), bps, by: "volume" },
      { limitX18: applyBps(m.openInterestX18, l.thinOiShareBps), bps, by: "open_interest" },
    );
  return all.reduce((a, b) => (b.limitX18 < a.limitX18 ? b : a));
}

/** What the position in this market could grow to each way, `more` included, in contracts. */
function reach(
  ctx: Pick<RiskContext, "account" | "history">,
  productId: number,
  more: readonly { amountX18: bigint }[] = [],
  waiting = true,
): { long: bigint; short: bigint; abs: bigint } {
  const mine = (x: { productId: number }): boolean => x.productId === productId;
  return worstExposure(ctx.account.positions.find(mine)?.amountX18 ?? 0n, [
    ...ctx.account.openOrders.filter(mine),
    ...(waiting ? (ctx.history.pending ?? []).filter(mine) : []),
    ...more,
  ]);
}

/**
 * What the vault may hold in all thin markets but this one. Whether a market is thin by its book is only
 * known where it was looked at, so those it once traded while they were thin are counted as well; if their
 * figures say that they have grown since, at most as much as one of them may be.
 */
function thinElsewhere(
  ctx: Pick<RiskContext, "account" | "history" | "markets" | "nowMs">,
  productId: number,
  eq: bigint,
  l: Limits,
): bigint {
  const seen = ctx.history.thin?.products ?? new Set<number>(),
    { positions, openOrders } = ctx.account,
    pending = ctx.history.pending ?? [];
  let t = 0n;
  for (const id of new Set([...positions, ...openOrders, ...pending].map((x) => x.productId))) {
    const m = ctx.markets.get(id),
      thin = m !== undefined && marketClass(m, null, ctx.nowMs, l) === "thin";
    if (id === productId || (!thin && !seen.has(id))) continue;
    const worth = mul(
      reach(ctx, id).abs,
      m?.oracleX18 ?? pending.filter((x) => x.productId === id).reduce((p, x) => max(p, x.priceX18), 0n),
    );
    t += thin ? worth : min(worth, applyBps(eq, l.thinPositionBps));
  }
  return t;
}

export interface SizeLimit {
  class: MarketClass;
  /** Of equity, x18 USD in the others. */
  limitBps: number | null;
  limitX18: bigint | null;
  limitedBy: Cap["by"] | null;
  /** The position with everything that could still add to it, each way, and the room left. */
  longX18: bigint;
  shortX18: bigint;
  /** For an order at the market. */
  leftBuyX18: bigint | null;
  leftSellX18: bigint | null;
  /** All thin markets together; null in other markets. */
  thinTotal: { usedX18: bigint; limitX18: bigint } | null;
  /** Set when Nado's smallest order does not fit: the equity from which it does. */
  minEquityX18: bigint | null;
}

/** The limit on the size of a position in this market and what is used of it. */
export function sizeLimit(
  ctx: Pick<RiskContext, "account" | "history" | "markets" | "vault" | "nowMs">,
  m: Market,
  book: Book | null,
  l: Limits,
): SizeLimit {
  const eq = effectiveEquity(ctx),
    cls = marketClass(m, book, ctx.nowMs, l),
    cap = positionCap(cls, m, book, eq, l),
    w = reach(ctx, m.productId),
    long = mul(pos(w.long), m.oracleX18),
    short = mul(pos(-w.short), m.oracleX18);
  const thinTotal =
    cls === "thin" && cap
      ? {
          usedX18: thinElsewhere(ctx, m.productId, eq, l) + max(long, short),
          limitX18: applyBps(eq, l.thinTotalBps),
        }
      : null;
  // Signed: whoever is long may sell that much more. A thin market beyond its limit is only left with
  // reduce-only orders.
  const most =
      cap &&
      (thinTotal
        ? min(cap.limitX18, thinTotal.limitX18 - (thinTotal.usedX18 - max(long, short)))
        : cap.limitX18),
    left = (used: bigint): bigint | null =>
      most === null
        ? null
        : cls === "thin" && max(long, short) > most
          ? 0n
          : pos(most - mul(used, m.oracleX18));
  return {
    class: cls,
    limitBps: cap?.bps ?? null,
    limitX18: cap?.limitX18 ?? null,
    limitedBy: cap?.by ?? null,
    longX18: long,
    shortX18: short,
    leftBuyX18: left(w.long),
    leftSellX18: left(-w.short),
    thinTotal,
    minEquityX18:
      cap && applyBps(eq, cap.bps) < m.minNotionalX18
        ? (m.minNotionalX18 * 10_000n) / BigInt(Math.max(1, Math.round(cap.bps)))
        : null,
  };
}

/**
 * What is wrong with the size of an order that adds to a position, going by the kind of market. Also asked
 * when a stop entry is left waiting.
 */
export function sizeProblems(
  o: Pick<OrderRequest, "productId" | "isBuy" | "amountX18"> & { rests: boolean },
  ctx: Pick<RiskContext, "account" | "history" | "markets" | "vault" | "nowMs">,
  m: Market,
  book: Book | null,
  l: Limits,
): Reason[] {
  const v: Reason[] = [],
    eq = effectiveEquity(ctx),
    cls = marketClass(m, book, ctx.nowMs, l),
    cap = positionCap(cls, m, book, eq, l);
  if (!cap) return v;
  const after = reach(ctx, o.productId, [{ amountX18: o.isBuy ? o.amountX18 : -o.amountX18 }]),
    p = ctx.account.positions.find((x) => x.productId === o.productId)?.amountX18 ?? 0n,
    pct = `${cap.bps / 100}%`;
  // A reduce-only order may close the position at any time and leaves the resting ones behind: together they
  // must fit without it as well.
  const behind = o.rests
    ? ctx.account.openOrders.reduce(
        (t, x) =>
          x.productId === o.productId && x.resting && !x.reduceOnly && x.amountX18 > 0n === o.isBuy
            ? t + abs(x.amountX18)
            : t,
        pos(o.isBuy ? p : -p) + o.amountX18,
      )
    : 0n;
  const here = mul(
    max(behind, cls === "thin" ? after.abs : o.isBuy ? pos(after.long) : pos(-after.short)),
    m.oracleX18,
  );
  if (applyBps(eq, cap.bps) < m.minNotionalX18)
    v.push(
      r(
        "VAULT_TOO_SMALL_FOR_MARKET",
        `This ${cls} market takes at most ${pct} of the vault's equity, $${show(applyBps(eq, cap.bps))}, and Nado's smallest order here is $${show(m.minNotionalX18)}; it needs about $${show((m.minNotionalX18 * 10_000n) / BigInt(Math.max(1, Math.round(cap.bps))), 0)} of equity`,
      ),
    );
  else if (here > cap.limitX18)
    v.push(
      cls === "thin"
        ? r(
            "THIN_POSITION",
            `Position in this thin market would be $${show(here, 0)}, limit $${show(cap.limitX18, 0)}`,
          )
        : r(
            "SMALL_MARKET_LIMIT",
            `Position in this small market would be $${show(here, 0)} with open orders and stop entries, limit $${show(cap.limitX18, 0)} (${pct} of equity); to close one, use a reduce-only order`,
          ),
    );
  if (cls === "thin" && here + thinElsewhere(ctx, o.productId, eq, l) > applyBps(eq, l.thinTotalBps))
    v.push(
      r("THIN_TOTAL", `Positions in thin markets would exceed ${l.thinTotalBps / 100}% of equity together`),
    );
  return v;
}

export function evaluateOrder(o: OrderRequest, ctx: RiskContext, l: Limits): Decision {
  const v: Reason[] = [];
  const add = (code: string, message: string) => {
    v.push(r(code, message));
  };
  const { mode, reasons } = computeMode(ctx, l);
  const metrics: Metrics = {
    referencePriceX18: null,
    worstCaseCostX18: null,
    expectedAvgPriceX18: null,
    leverageAfterX100: null,
    orderNotionalX18: null,
    depthX18: null,
  };
  const done = (): Decision => ({ ok: v.length === 0, mode, violations: v, metrics });
  const { account: a, vault, history: h, nowMs } = ctx;

  // --- who may trade at all ---
  if (ctx.controls.killSwitch) add("KILL_SWITCH", "Trading is stopped on the whole platform");
  if (vault.status !== "Active" && vault.status !== "Closing")
    add("VAULT_NOT_ACTIVE", `Vault status is ${vault.status}`);
  if (mode === "halted" && v.length === 0) add("VAULT_HALTED", reasons.map((x) => x.message).join("; "));
  if (mode === "reduce_only" && !o.reduceOnly)
    add("REDUCE_ONLY_MODE", `Only reduce-only orders: ${reasons.map((x) => x.message).join("; ")}`);
  if (ctx.controls.keeperLate && !o.reduceOnly)
    add(
      "KEEPER_LATE",
      "The relay's checks of this vault are late; until they are back only reduce-only orders",
    );
  if (a.hasIsolated && !o.reduceOnly) add("ISOLATED_POSITION", "Close the isolated position first");

  // --- shape of the order ---
  const m = ctx.markets.get(o.productId);
  if (!m) {
    add("MARKET_NOT_ALLOWED", "Unknown market");
    return done();
  }
  if (m.type !== "perp") add("MARKET_NOT_PERP", "Only perpetuals can be traded");
  if (o.priceX18 <= 0n || o.amountX18 <= 0n) {
    add("BAD_SIZE_INCREMENT", "Price and size must be positive");
    return done();
  }
  if (m.oracleX18 <= 0n) {
    add("STALE_ORACLE", "No oracle price");
    return done();
  }
  if (m.priceIncrementX18 > 0n && o.priceX18 % m.priceIncrementX18 !== 0n)
    add("BAD_PRICE_INCREMENT", `Price must be a multiple of ${show(m.priceIncrementX18, 6)}`);
  if (m.sizeIncrementX18 > 0n && o.amountX18 % m.sizeIncrementX18 !== 0n)
    add("BAD_SIZE_INCREMENT", `Size must be a multiple of ${show(m.sizeIncrementX18, 6)}`);
  const ttl = o.expirationSec - Math.floor(nowMs / 1000);
  // A short life is also the dead man's switch: if the relay dies, resting orders lapse by themselves.
  if (!Number.isSafeInteger(o.expirationSec) || ttl < l.minOrderTtlSec || ttl > l.maxOrderTtlSec)
    add("BAD_EXPIRATION", `Expiration must be ${l.minOrderTtlSec} to ${l.maxOrderTtlSec} seconds ahead`);
  const taker = o.orderType === OrderType.IOC || o.orderType === OrderType.FOK;
  if (o.reduceOnly && !taker) add("REDUCE_ONLY_TYPE", "Nado accepts reduce-only only on IOC and FOK orders");

  // --- freshness ---
  if (nowMs - m.oracleTimeMs > l.maxOracleAgeMs)
    add("STALE_ORACLE", `Oracle price is ${Math.round((nowMs - m.oracleTimeMs) / 1000)}s old`);
  if (nowMs - a.timeMs > l.maxAccountAgeMs) add("STALE_ACCOUNT", "Account state is stale");
  if (!ctx.book || nowMs - ctx.book.timeMs > l.maxBookAgeMs)
    add("STALE_BOOK", "Order book is stale or missing");

  // --- does it add risk? ---
  const position = a.positions.find((p) => p.productId === o.productId)?.amountX18 ?? 0n;
  const signed = o.isBuy ? o.amountX18 : -o.amountX18;
  const here = a.openOrders.filter((x) => x.productId === o.productId);
  const asOrder: OpenOrder = {
    digest: "",
    productId: o.productId,
    amountX18: signed,
    priceX18: o.priceX18,
    reduceOnly: o.reduceOnly,
    resting: !taker,
    refX18: null,
  };
  const before = worstExposure(position, here),
    after = worstExposure(position, [...here, asOrder]);
  const grows =
    !o.reduceOnly &&
    (after.abs > before.abs || after.long > pos(before.long) || after.short < -pos(-before.short));
  const notional = mul(o.amountX18, max(m.oracleX18, o.priceX18));
  metrics.orderNotionalX18 = notional;
  if (o.reduceOnly) {
    if (position === 0n || position > 0n === o.isBuy)
      add("REDUCE_ONLY_DIRECTION", "There is no opposite position to reduce");
    else if (o.amountX18 > abs(position)) add("REDUCE_ONLY_DIRECTION", "Larger than the position");
  } else if (mul(o.amountX18, o.priceX18) < m.minNotionalX18)
    add("BELOW_MIN_NOTIONAL", `Order must be worth at least $${show(m.minNotionalX18)}`);

  // --- price ---
  const book = ctx.book ? withoutOwn(ctx.book, here) : null;
  const mid = bookMid(book);
  const ref = referencePrice(o.isBuy, m.oracleX18, mid);
  metrics.referencePriceX18 = ref;
  // An order that rests while a reduce-only one closes the position would turn it round. In a market with any
  // problem, or not the vault's any more, only reduce-only orders count as closing. They keep the ordinary
  // band: getting out must stay possible.
  const problems = o.reduceOnly ? [] : ordinaryProblems(m, book, nowMs, l),
    small = thinReasons(problems).length > 0,
    opens = grows || problems.length > 0 || (!o.reduceOnly && !mayTrade(vault, o.productId));
  const thin = l.thinMarkets > 0 && opens && small;
  if (thin) metrics.thin = true;
  const band = taker
    ? thin
      ? l.thinTakerBandBps
      : l.takerBandBps
    : thin
      ? l.thinMakerBandBps
      : l.makerBandBps;
  const limit = o.isBuy ? ref + applyBps(ref, band) : ref - applyBps(ref, band);
  if (o.isBuy ? o.priceX18 > limit : o.priceX18 < limit)
    add(
      taker ? "PRICE_BAND_TAKER" : "PRICE_BAND_MAKER",
      `Limit price is more than ${band} bps worse than the reference ${show(ref, 4)}`,
    );
  // An IOC or FOK that is still being confirmed never rests, so there is nothing of it to trade against.
  if (
    here.some(
      (x) =>
        x.resting &&
        !x.gone &&
        x.amountX18 > 0n !== o.isBuy &&
        (o.isBuy ? o.priceX18 >= x.priceX18 : o.priceX18 <= x.priceX18),
    )
  )
    add("SELF_CROSS", "Would trade against this vault's own resting order");

  if (book) {
    const side = o.isBuy ? book.asks : book.bids;
    const sim = simulateTake(side, o.isBuy, o.priceX18, o.amountX18);
    metrics.expectedAvgPriceX18 = sim.avg;
    if (sim.avg !== null) {
      const slip = ratioBps(pos(o.isBuy ? sim.avg - ref : ref - sim.avg), ref);
      if (slip > l.maxSlippageBps && opens)
        add(
          "SLIPPAGE",
          `Expected fill is ${slip.toFixed(1)} bps worse than the reference, limit ${l.maxSlippageBps}`,
        );
    }
    const bids = depthWithin(book.bids, false, m.oracleX18 - applyBps(m.oracleX18, l.takerBandBps));
    const asks = depthWithin(book.asks, true, m.oracleX18 + applyBps(m.oracleX18, l.takerBandBps));
    const depth = taker ? (o.isBuy ? asks : bids) : min(bids, asks);
    metrics.depthX18 = depth;
    // Reductions must stay possible in a thin book; the price band and the budget still apply to them.
    if (opens) {
      if (notional > applyBps(depth, l.orderDepthShareBps))
        add(
          "ORDER_VS_DEPTH",
          `Order is $${show(notional, 0)}; limit is ${l.orderDepthShareBps / 100}% of $${show(depth, 0)} nearby depth`,
        );
      const target = mul(after.abs, m.oracleX18);
      if (target > applyBps(min(bids, asks), l.positionDepthShareBps))
        add("POSITION_VS_DEPTH", "Position would be too large to exit through this order book");
      if (target > applyBps(m.openInterestX18, l.positionOiShareBps))
        add(
          "POSITION_VS_OI",
          `Position would exceed ${l.positionOiShareBps / 100}% of the market's open interest`,
        );
    }
  }

  // --- market quality, only for new exposure ---
  const eq = effectiveEquity(ctx);
  if (opens) {
    if (!mayTrade(vault, o.productId)) add("MARKET_NOT_ALLOWED", "Not in this vault's list of markets");
    for (const p of marketProblems(m, book, nowMs, l))
      if (!v.some((x) => x.code === p.code))
        v.push(
          grows ? p : { ...p, message: `${p.message}; here a position is closed with a reduce-only order` },
        );
    if (eq <= 0n || a.maintHealthX18 <= 0n || a.initHealthX18 <= 0n)
      add("ACCOUNT_UNHEALTHY", "Not enough free collateral");
  }

  if (grows || thin || (!o.reduceOnly && !taker))
    v.push(...sizeProblems({ ...o, rests: !taker }, ctx, m, book, l));
  if (thin) {
    const t = h.thin;
    for (const [lost, bps, name] of [
      [t?.loss?.[0], l.thinLoss24hBps, "24 hours"],
      [t?.loss?.[1], l.thinLoss7dBps, "7 days"],
      [t?.loss?.[2], l.thinLoss30dBps, "30 days"],
    ] as const)
      if (lost === undefined || lost >= applyBps(eq, bps)) {
        add(
          "THIN_LOSS",
          lost === undefined
            ? "What was lost in thin markets is not known"
            : `Lost ${bps / 100}% of equity in thin markets within ${name}`,
        );
        break;
      }
  }

  // --- leverage and distance to liquidation ---
  const exp = portfolioExposure(a, ctx.markets, asOrder);
  const maxLev = leverageLimit(vault.maxLeverageX100, l);
  metrics.leverageAfterX100 = eq > 0n ? Math.ceil(ratioBps(exp.notional, eq) / 100) : null;
  if (opens) {
    if (exp.missing.length)
      add("STALE_ACCOUNT", `No market data for positions in products ${exp.missing.join(", ")}`);
    if (exp.notional * 100n > eq * BigInt(Math.floor(maxLev)))
      add(
        "LEVERAGE",
        `Leverage including open orders would be ${((metrics.leverageAfterX100 ?? 0) / 100).toFixed(2)}x, limit ${(maxLev / 100).toFixed(2)}x`,
      );
    if (exp.maintMargin > applyBps(eq, l.maxMarginUsageBps))
      add("MARGIN_BUFFER", "Too close to liquidation after this order");
    const pays = o.isBuy ? m.fundingRate24h : -m.fundingRate24h;
    if (pays > 0) {
      const exposure = mul(o.isBuy ? pos(after.long) : pos(-after.short), m.oracleX18);
      const perDay = ratioBps(exposure, eq) * pays;
      const total = eq > 0n ? perDay + fundingElsewhere(ctx, o.productId, eq) : perDay;
      if (perDay > l.maxFundingCostDayBps)
        add(
          "FUNDING_AGAINST",
          `Funding would cost about ${perDay.toFixed(0)} bps of equity a day, limit ${l.maxFundingCostDayBps}`,
        );
      else if (total > l.maxFundingCostDayBps)
        add(
          "FUNDING_AGAINST",
          `Funding of all markets together would cost about ${total.toFixed(0)} bps of equity a day, limit ${l.maxFundingCostDayBps}`,
        );
    }
  }

  // --- running totals ---
  const cost = priceCost(o.isBuy, o.priceX18, taker ? ref : movedAgainst(o.isBuy, ref, m, l), o.amountX18);
  metrics.worstCaseCostX18 = cost;
  if (cost > 0n) {
    const reserved = reservedCost(a.openOrders, ctx.markets, l, new Map([[o.productId, mid]])) + cost;
    for (const b of costBudgets(ctx, l, o.reduceOnly)) if (reserved > b.leftX18) add(b.code, b.message);
  }
  if (opens) {
    const resting = a.openOrders.reduce((t, x) => t + mul(abs(x.amountX18), x.priceX18), 0n);
    if (
      l.turnover24hX100 !== null &&
      (h.turnover24hX18 + resting + notional) * 100n > eq * BigInt(l.turnover24hX100)
    )
      add("TURNOVER_24H", `Traded volume in 24h would exceed ${l.turnover24hX100 / 100}x equity`);
    if (h.ordersLast24h >= l.ordersPerDay) add("ORDER_RATE_DAY", `More than ${l.ordersPerDay} orders in 24h`);
  }
  if (h.ordersLastMinute >= l.ordersPerMinute)
    add("ORDER_RATE_MINUTE", `More than ${l.ordersPerMinute} orders a minute`);
  if (!taker && l.maxRestingX100 > 0) {
    const rest = a.openOrders.reduce((t, x) => (x.resting ? t + mul(abs(x.amountX18), x.priceX18) : t), 0n);
    if ((rest + notional) * 100n > eq * BigInt(l.maxRestingX100))
      add("RESTING_NOTIONAL", `Resting orders together would exceed ${l.maxRestingX100 / 100}x equity`);
  }
  if (!o.reduceOnly) {
    const used = openMarkets(a, h.waiting);
    if (!used.has(o.productId) && used.size >= l.maxOpenMarkets)
      add(
        "OPEN_MARKET_COUNT",
        `At most ${l.maxOpenMarkets} markets at a time, open orders and stop entries included`,
      );
  }
  if (!taker && a.openOrders.length >= l.maxOpenOrders)
    add("OPEN_ORDER_COUNT", `At most ${l.maxOpenOrders} resting orders`);
  return done();
}

const COST = /^COST_BUDGET/;
/** Whether the budgets for bad prices are all that stands in this order's way. */
export const onlyCost = (d: Decision): boolean => !d.ok && d.violations.every((x) => COST.test(x.code));

/**
 * The three budgets for bad prices and what is left of each, before orders already sent. They are a share of
 * the money that bears the loss. For an order that may open something that is what stays when everybody who
 * has asked to leave is gone. One that can only make a position smaller also counts those who have asked but
 * have no price yet: they bear every loss of the open position like the rest, and with nearly everybody
 * leaving it could otherwise not be closed until their round ends. What is owed (locked in or already priced)
 * counts for neither. So nobody can lose a larger part than without the request.
 */
function costBudgets(
  ctx: Pick<RiskContext, "account" | "vault" | "history">,
  l: Limits,
  reduceOnly: boolean,
): (Reason & { leftX18: bigint })[] {
  const h = ctx.history,
    base = reduceOnly ? pos(ctx.account.equityX18 - ctx.vault.owedX18) : effectiveEquity(ctx),
    left = (bps: number, used: bigint): bigint =>
      applyBps(base, bps * (reduceOnly ? 1 + l.reduceBudgetExtraBps / 10_000 : 1)) - used;
  return [
    {
      ...r(
        "COST_BUDGET_24H",
        "Worst-case execution cost would exceed the 24h budget; use a limit price closer to the oracle or a smaller size",
      ),
      leftX18: left(l.costBudget24hBps, h.costUsed24hX18),
    },
    {
      ...r("COST_BUDGET_7D", "Worst-case execution cost would exceed the 7-day budget"),
      leftX18: left(l.costBudget7dBps, h.costUsed7dX18),
    },
    {
      ...r("COST_BUDGET_30D", "Worst-case execution cost would exceed the 30-day budget"),
      leftX18: left(l.costBudget30dBps, h.costUsed30dX18),
    },
  ];
}

/**
 * What an order may still give away against the reference: the least that any of the budgets has left once
 * everything sent before has traded at its worst.
 */
const costLeft = (
  ctx: RiskContext,
  l: Limits,
  reduceOnly: boolean,
  mids: ReadonlyMap<number, bigint | null>,
): bigint => {
  const [day, week, month] = costBudgets(ctx, l, reduceOnly).map((b) => b.leftX18);
  return min(day!, week!, month!) - reservedCost(ctx.account.openOrders, ctx.markets, l, mids);
};

/**
 * The same order as far as the budgets for bad prices can pay for it. They are charged before it is sent and
 * at the worst price it allows, up to a third of a percent, while most books begin a few hundredths of a
 * percent from the reference: a position of five times equity could then not be closed at all. So: the widest
 * price that can be paid for all of it, if the book takes all of it there. If not, the largest part that the
 * book takes at a price that half of what is left pays for: the oracle may be a few seconds behind, and a
 * position that has to be closed must not use up everything on one such moment. What a part really costs is
 * known once it has traded, and the next order starts from that. Never a worse price than asked for and never
 * more of it, so the budgets hold as before. Null: nothing would trade. Whoever calls judges the result
 * again.
 */
export function affordable(o: OrderRequest, ctx: RiskContext, l: Limits): OrderRequest | null {
  const m = ctx.markets.get(o.productId);
  if (
    !m ||
    !ctx.book ||
    m.oracleX18 <= 0n ||
    o.amountX18 <= 0n ||
    (o.orderType !== OrderType.IOC && o.orderType !== OrderType.FOK)
  )
    return null;
  const book = withoutOwn(
      ctx.book,
      ctx.account.openOrders.filter((x) => x.productId === o.productId),
    ),
    mid = bookMid(book),
    ref = referencePrice(o.isBuy, m.oracleX18, mid),
    levels = o.isBuy ? book.asks : book.bids;
  const given = (price: bigint): bigint => pos(o.isBuy ? price - ref : ref - price),
    asked = given(o.priceX18),
    left = costLeft(ctx, l, o.reduceOnly, new Map([[o.productId, mid]])),
    half = left / 2n;
  if (asked === 0n) return o;
  if (half <= 0n) return null;
  const at = (amountX18: bigint, money: bigint): OrderRequest => {
    const d = min(asked, div(money, amountX18));
    return {
      ...o,
      amountX18,
      priceX18: o.isBuy ? roundDown(ref + d, m.priceIncrementX18) : roundUp(ref - d, m.priceIncrementX18),
    };
  };
  const whole = at(o.amountX18, left);
  if (simulateTake(levels, o.isBuy, whole.priceX18, o.amountX18).filled === o.amountX18) return whole;
  // turning a position round is done whole or not at all
  if (!o.reduceOnly || o.orderType === OrderType.FOK) return null;
  let there = 0n,
    part = 0n;
  for (const [price, size] of levels) {
    const d = given(price);
    if (d > asked) break;
    there += size;
    part = max(part, min(there, o.amountX18, d > 0n ? div(half, d) : o.amountX18));
  }
  part = roundDown(part, m.sizeIncrementX18);
  // Every order costs a fee of its own and one of the day's orders: no crumbs.
  return part > 0n && mul(part, ref) >= min(m.minNotionalX18, mul(o.amountX18, ref) / 10n)
    ? at(part, half)
    : null;
}

/** Markets with a position, or with something that may still open one. */
export const openMarkets = (
  a: Pick<Account, "positions" | "openOrders">,
  waiting: readonly number[] = [],
): Set<number> =>
  new Set(
    [...a.positions.filter((p) => p.amountX18 !== 0n), ...a.openOrders.filter((o) => !o.reduceOnly)]
      .map((x) => x.productId)
      .concat(waiting),
  );

/**
 * Has the market become too small for an order that rests there already? Further below the limits than for a
 * new order, so that a market which moves around them does not lose an honest trader's place in the queue.
 * Without a book only volume and open interest are judged.
 */
const lower = (l: Limits): Limits => ({
  ...l,
  minVolume24hX18: (l.minVolume24hX18 * 8n) / 10n,
  minOpenInterestX18: (l.minOpenInterestX18 * 8n) / 10n,
  minDepthX18: l.minDepthX18 / 2n,
  maxSpreadBps: l.maxSpreadBps * 2,
});

function shrunk(m: Market, book: Book | null, nowMs: number, l: Limits): boolean {
  return (
    thinReasons(ordinaryProblems(m, book, nowMs, lower(l))).some(
      (x) => book !== null || (x.code !== "ILLIQUID_DEPTH" && x.code !== "SPREAD_TOO_WIDE"),
    ) && !(l.thinMarkets && (book === null || thinEnough(m, book, l)))
  );
}

/**
 * An order goes only when it is this far beyond, or a price that moves a little would take what was allowed a
 * moment ago.
 */
const OVER_BPS = 1000;

/**
 * Resting orders that would take a position in a small or thin market further beyond its limit. The first
 * ones stay while they fit. As with `shrunk`, a market has to be well below the lines, and one whose volume
 * is only unknown at the moment costs nobody an order.
 */
function overSize(ctx: Omit<RiskContext, "book">, books: Map<number, Book>, l: Limits): Set<string> {
  const out = new Set<string>(),
    eq = effectiveEquity(ctx),
    { openOrders, positions } = ctx.account,
    most = (bps: number): bigint => applyBps(applyBps(eq, bps), 10_000 + OVER_BPS),
    low = lower(l);
  const grows = openOrders.filter((x) => !x.reduceOnly),
    kind = new Map<number, MarketClass>();
  for (const id of new Set([...grows, ...positions].map((x) => x.productId))) {
    const m = ctx.markets.get(id),
      raw = books.get(id);
    if (m)
      kind.set(
        id,
        marketClass(
          m,
          raw
            ? withoutOwn(
                raw,
                openOrders.filter((x) => x.productId === id),
              )
            : null,
          ctx.nowMs,
          low,
        ),
      );
  }
  let thin = 0n; // held in all of them; orders join as they are found to fit
  for (const p of positions)
    if (kind.get(p.productId) === "thin")
      thin += mul(abs(p.amountX18), ctx.markets.get(p.productId)!.oracleX18);
  for (const id of new Set(grows.map((x) => x.productId))) {
    const m = ctx.markets.get(id),
      cls = kind.get(id);
    if (
      !m ||
      !cls ||
      cls === "large" ||
      (cls === "thin" && !l.thinMarkets) ||
      (cls === "small" && typeof m.volumeDayX18 !== "bigint")
    )
      continue;
    const held = positions.find((p) => p.productId === id)?.amountX18 ?? 0n;
    for (const isBuy of [true, false]) {
      let at = isBuy ? held : -held;
      for (const o of grows.filter((x) => x.productId === id && x.amountX18 > 0n === isBuy)) {
        const next = at + abs(o.amountX18),
          adds = mul(pos(next) - pos(at), m.oracleX18);
        if (
          o.resting &&
          adds > 0n &&
          (mul(next, m.oracleX18) > most(cls === "thin" ? l.thinPositionBps : l.smallPositionBps) ||
            (cls === "thin" && thin + adds > most(l.thinTotalBps)))
        ) {
          out.add(o.digest);
          continue;
        }
        at = next;
        if (cls === "thin") thin += adds;
      }
    }
  }
  return out;
}

/**
 * Resting orders to pull: the price moved and they became a gift, the market closed or became too small, or
 * the vault may only reduce. `lists`: the figures of the markets are up to date.
 */
export function staleOrders(
  ctx: Omit<RiskContext, "book">,
  books: Map<number, Book>,
  l: Limits,
  lists = true,
): { digest: string; productId: number; why: string }[] {
  const { mode } = computeMode(ctx, l),
    t = ctx.history.thin,
    eq = effectiveEquity(ctx);
  const spent =
    !!t?.loss &&
    (
      [
        [0, l.thinLoss24hBps],
        [1, l.thinLoss7dBps],
        [2, l.thinLoss30dBps],
      ] as const
    ).some(([i, bps]) => t.loss![i] >= applyBps(eq, bps));
  const out: { digest: string; productId: number; why: string }[] = [],
    beyond = lists ? overSize(ctx, books, l) : new Set<string>();
  for (const o of ctx.account.openOrders) {
    // an IOC or FOK is never on the book; it is only listed until its fills are known
    if (!o.resting) continue;
    const m = ctx.markets.get(o.productId);
    const push = (why: string) => out.push({ digest: o.digest, productId: o.productId, why });
    if (mode !== "normal") {
      push(`vault is ${mode}`);
      continue;
    }
    if (!m || m.oracleX18 <= 0n || ctx.nowMs - m.oracleTimeMs > l.maxOracleAgeMs) {
      push("no fresh oracle price");
      continue;
    }
    if (
      m.tradingStatus !== "live" ||
      m.assetClass === "unsupported" ||
      !sessionOpen(m.assetClass, ctx.nowMs, l.extraClosedDays) ||
      m.venueSessionOpen === false
    ) {
      push("market closed");
      continue;
    }
    if (!mayTrade(ctx.vault, o.productId)) {
      push("market not allowed any more");
      continue;
    }
    const isBuy = o.amountX18 > 0n;
    const raw = books.get(o.productId),
      book = raw
        ? withoutOwn(
            raw,
            ctx.account.openOrders.filter((x) => x.productId === o.productId),
          )
        : null;
    if (
      lists &&
      l.thinMarkets &&
      spent &&
      (t!.products.has(o.productId) || thinReasons(ordinaryProblems(m, book, ctx.nowMs, l)).length)
    ) {
      push("loss limit in small markets reached");
      continue;
    }
    if (lists && shrunk(m, book, ctx.nowMs, l)) {
      push("market too small");
      continue;
    }
    if (beyond.has(o.digest)) {
      push("beyond the limit for a market of this size");
      continue;
    }
    const ref = referencePrice(isBuy, m.oracleX18, bookMid(book));
    const worse = isBuy ? o.priceX18 - ref : ref - o.priceX18;
    if (worse > applyBps(ref, l.makerBandBps * 1.5)) push("price moved through the order");
  }
  return out;
}
