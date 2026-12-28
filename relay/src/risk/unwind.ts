/**
 * Relay-driven reductions: free margin for withdrawals, deleverage, flatten. Pure planning; every slice is
 * reduce-only IOC.
 *
 * These sales have to happen in whatever market there is, so a slice is priced from the less favourable of
 * oracle and mid, and what all slices of a vault may cost is limited by the caller (`roomX18`).
 */
import { abs, applyBps, div, max, min, mul, ONE, pos, ratioBps, roundDown, roundUp } from "../units.ts";
import { bookMid, referencePrice } from "./engine.ts";
import type { Limits } from "./limits.ts";
import type { Account, Book, Market } from "./types.ts";

export interface Slice {
  productId: number;
  isBuy: boolean;
  amountX18: bigint;
  priceX18: bigint;
  /** What the cost is measured from. */
  refX18: bigint;
  /** Tight band only, because the cost cap is spent. */
  capped: boolean;
}

export interface UnwindPlan {
  /** Band per product, bps. */
  band: (productId: number) => number;
  /** What the slices may still cost in total; null = no limit. */
  roomX18: bigint | null;
  /** Band once the room is used up, bps. */
  tightBps: number;
}

/**
 * The tight band. Narrower for a highly leveraged vault, so that closing all of it cannot give away more than
 * the 24h cost cap.
 */
export function tightBand(a: Account, markets: Map<number, Market>, l: Limits): number {
  const notional = a.positions.reduce(
    (t, p) => t + mul(abs(p.amountX18), markets.get(p.productId)?.oracleX18 ?? 0n),
    0n,
  );
  return Math.min(
    l.unwindTightBandBps,
    notional > 0n ? (l.unwindCostCap24hBps * ratioBps(pos(a.equityX18), notional)) / 10_000 : Infinity,
  );
}

const maintRate = (m: Market, isLong: boolean): bigint =>
  isLong ? ONE - m.longWeightMaintX18 : m.shortWeightMaintX18 - ONE;

/**
 * What Nado's liquidation takes: a fifth of the maintenance margin rate, at least 0.5% (docs.nado.xyz,
 * "Liquidations").
 */
export const liquidationPenaltyBps = (m: Market, isLong: boolean): number =>
  Math.max(ratioBps(maintRate(m, isLong), ONE) / 5, 50);

/** Share of equity taken by maintenance margin, bps. Liquidation starts at 10,000. */
export const marginUsageBps = (a: Account): number =>
  a.positions.some((p) => p.amountX18 !== 0n)
    ? a.equityX18 > 0n
      ? ratioBps(pos(a.equityX18 - a.maintHealthX18), a.equityX18)
      : Infinity
    : 0;

/**
 * The mid counts only as far as the normal dislocation limit: with nobody on the other side of the book,
 * anyone could move it out of reach and block an exit.
 */
export function unwindReference(isBuy: boolean, oracle: bigint, mid: bigint | null, l: Limits): bigint {
  const d = applyBps(oracle, l.maxDislocationBps);
  return referencePrice(isBuy, oracle, mid === null ? null : min(max(mid, oracle - d), oracle + d));
}

/**
 * USD of position to close: to make the owed cash withdrawable, to respect leverage on what remains, and to
 * stay off liquidation.
 */
export function reductionNeeded(
  account: Account,
  markets: Map<number, Market>,
  owedX18: bigint,
  maxLeverageX100: number,
  l: Limits,
): bigint {
  let notional = 0n,
    weighted = 0n;
  for (const p of account.positions) {
    const m = markets.get(p.productId);
    if (!m) continue;
    const n = mul(abs(p.amountX18), m.oracleX18);
    notional += n;
    weighted += mul(n, 2n * maintRate(m, p.amountX18 > 0n)); // initial margin is about twice maintenance
  }
  if (notional === 0n) return 0n;
  let need = 0n;
  if (owedX18 > 0n) {
    const shortfall = pos(owedX18 + applyBps(owedX18, 100) - account.withdrawableX18);
    if (shortfall > 0n) {
      const rate = max(div(weighted, notional), ONE / 100n);
      need = max(need, div(shortfall, rate));
    }
    need = max(need, pos(notional - (pos(account.equityX18 - owedX18) * BigInt(maxLeverageX100)) / 100n));
  }
  const margin = account.equityX18 - account.maintHealthX18;
  const target = applyBps(account.equityX18, l.deleverageAtMarginUsageBps);
  if (margin > target && margin > 0n)
    need = max(need, mul(notional, div(margin - applyBps(target, 7500), margin)));
  return min(need, notional);
}

/** One slice within `band`. Null when nothing sensible fits into `room`. */
function slice(
  m: Market,
  b: Book,
  position: bigint,
  left: bigint,
  band: number,
  room: bigint | null,
  l: Limits,
): Omit<Slice, "capped"> | null {
  const isBuy = position < 0n,
    size = abs(position),
    ref = unwindReference(isBuy, m.oracleX18, bookMid(b), l);
  const d = applyBps(ref, band),
    limit = isBuy ? ref + d : ref - d;
  const inside = (isBuy ? b.asks : b.bids).filter(([px]) => (isBuy ? px <= limit : px >= limit)),
    depth = inside.reduce((t, [, s]) => t + s, 0n);
  const floor = m.minNotionalX18 + applyBps(m.minNotionalX18, 1000); // 10% over Nado's minimum
  const minSize = roundUp(div(floor, min(m.oracleX18, limit)), m.sizeIncrementX18);
  let want = min(size, roundUp(div(left, m.oracleX18), m.sizeIncrementX18));
  // Nobody within the band: a small order at its edge. It costs nothing if it finds nobody, and only its
  // failure lets the band widen.
  want = min(
    want,
    max(
      roundDown(depth > 0n ? applyBps(depth, l.unwindDepthShareBps) : size / 10n, m.sizeIncrementX18),
      minSize,
    ),
  );
  want = min(max(want, minSize), size);
  if (size - want < minSize) want = size; // do not leave a remainder too small to close later
  const priceFor = (amount: bigint): bigint => {
    // Tightest price that fills this slice in the visible book, never beyond the band.
    let acc = 0n,
      price = limit;
    for (const [px, s] of inside) {
      acc += s;
      price = px;
      if (acc >= amount) break;
    }
    if (acc < amount) price = limit;
    return isBuy ? roundDown(price, m.priceIncrementX18) : roundUp(price, m.priceIncrementX18);
  };
  let price = priceFor(want);
  if (room !== null) {
    const unit = pos(isBuy ? price - ref : ref - price);
    if (mul(unit, want) > room) {
      want = roundDown(div(pos(room), unit), m.sizeIncrementX18);
      if (want < minSize || size - want < minSize) return null;
      price = priceFor(want);
    }
  }
  return { productId: m.productId, isBuy, amountX18: want, priceX18: price, refX18: ref };
}

/**
 * One slice per position until `closeNotionalX18` is covered, largest positions first. When the cost
 * allowance is spent, slices go on at the tight band.
 */
export function planSlices(
  account: Account,
  markets: Map<number, Market>,
  books: Map<number, Book>,
  closeNotionalX18: bigint,
  plan: UnwindPlan,
  l: Limits,
): Slice[] {
  const items = account.positions
    .filter((p) => p.amountX18 !== 0n)
    .flatMap((p) => {
      const m = markets.get(p.productId),
        b = books.get(p.productId);
      return m && b && m.oracleX18 > 0n ? [{ p, m, b, n: mul(abs(p.amountX18), m.oracleX18) }] : [];
    })
    .sort((x, y) => (y.n > x.n ? 1 : -1));
  const out: Slice[] = [];
  let left = closeNotionalX18,
    room = plan.roomX18;
  for (const { p, m, b, n } of items) {
    if (left <= 0n) break;
    const band = plan.band(p.productId),
      normal = slice(m, b, p.amountX18, left, band, band <= plan.tightBps ? null : room, l);
    const s = normal ?? slice(m, b, p.amountX18, left, plan.tightBps, null, l);
    if (!s) continue;
    out.push({ ...s, capped: normal === null });
    if (room !== null)
      room = pos(room - pos(mul(s.isBuy ? s.priceX18 - s.refX18 : s.refX18 - s.priceX18, s.amountX18)));
    left -= min(n, mul(s.amountX18, m.oracleX18));
  }
  return out;
}
