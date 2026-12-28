/** How rows look in the API; the same in answers and in the stream. */
import type { FillRow, OrderRowDb, StandingRow, TriggerRow } from "./db.ts";
import type { Context, Service } from "./service.ts";
import { stopPrice } from "./triggers.ts";
import { abs, div, mul } from "./units.ts";

/** Orders to show as open: not those whose outcome is known and only waits for its confirmation. */
export const shownOpen = (list: OrderRowDb[]): OrderRowDb[] => list.filter((o) => !o.told);

const shown = (o: OrderRowDb): { status: string; filledX18: bigint } =>
  o.status === "open" && o.told ? o.told : o;

/** `trader`: the vault's; old orders have no author of their own. */
export const orderView = (o: OrderRowDb, symbol: string | null, trader: string) => ({
  id: o.id,
  digest: o.digest,
  productId: o.productId,
  symbol,
  isBuy: o.isBuy,
  priceX18: o.priceX18,
  amountX18: o.amountX18,
  filledX18: shown(o).filledX18,
  orderType: o.orderType,
  reduceOnly: o.reduceOnly,
  source: o.source,
  status: shown(o).status,
  reason: o.reason,
  createdAt: Math.floor(o.createdMs / 1000),
  expiration: o.expiration,
  author: o.source === "relay" ? null : (o.author ?? trader),
  viaSession: o.session !== null,
  kind: o.kind ?? (o.source === "relay" ? "relay" : "order"),
  standingId: o.standingId,
  askedX18: o.askedX18 ?? null,
});

export const standingView = (t: StandingRow, symbol: string | null, filledX18: bigint) => ({
  id: t.id,
  productId: t.productId,
  symbol,
  isBuy: t.isBuy,
  priceX18: t.priceX18,
  amountX18: t.amountX18,
  filledX18,
  orderType: t.orderType,
  status: t.status,
  reason: t.reason,
  digest: t.digest,
  author: t.author,
  viaSession: t.session !== null,
  createdAt: Math.floor(t.createdMs / 1000),
  expiration: t.expiration,
});

export const triggerView = (t: TriggerRow, symbol: string | null, orders: string[]) => ({
  id: t.id,
  productId: t.productId,
  symbol,
  isBuy: t.isBuy,
  triggerPriceX18: stopPrice(t),
  triggerAbove: t.above,
  amountX18: t.amountX18,
  slippageBps: t.slippageBps,
  status: t.status,
  reason: t.reason,
  author: t.author,
  viaSession: t.session !== null,
  createdAt: Math.floor(t.createdMs / 1000),
  expiration: t.expiration,
  triggeredAt: t.triggeredMs === null ? null : Math.floor(t.triggeredMs / 1000),
  orders,
  reduceOnly: t.reduceOnly,
  trailBps: t.trailBps,
  trailX18: t.trailX18,
  peakX18: t.peakX18,
  shareBps: t.shareBps,
  limitPriceX18: t.limitX18,
  attachedTo: t.attachedTo,
  active: t.active,
  standingId: t.standingId,
});

/**
 * Figures of a position from the vault's own fills; null while they do not explain the position Nado shows.
 */
const ledgerView = (s: Service, vault: string, productId: number, amountX18: bigint) => {
  const p = s.pnl.of(vault).open.get(productId);
  return !p || p.amountX18 !== amountX18
    ? { avgEntryPriceX18: null, realizedPnlX18: null, feesX18: null, fundingPaidX18: null, openedAt: null }
    : {
        avgEntryPriceX18: abs(div(p.entryQuoteX18, p.amountX18)),
        realizedPnlX18: p.realizedX18,
        feesX18: p.feesX18,
        fundingPaidX18: s.db.fundingPaidSince(vault, productId, p.openedAt),
        openedAt: p.openedAt,
      };
};

export const positionsView = (s: Service, vault: string, x: Context) => ({
  positions: x.account.positions.map((q) => {
    const m = x.markets.get(q.productId),
      value = mul(q.amountX18, m?.oracleX18 ?? 0n);
    return {
      productId: q.productId,
      symbol: m?.symbol ?? null,
      amountX18: q.amountX18,
      notionalX18: abs(value),
      entryPriceX18: abs(div(q.vQuoteX18, q.amountX18)),
      oraclePriceX18: m?.oracleX18 ?? null,
      unrealizedPnlX18: value + q.vQuoteX18,
      ...ledgerView(s, vault, q.productId, q.amountX18),
    };
  }),
  updatedAt: Math.floor(x.account.timeMs / 1000),
});

export const fillView = (f: FillRow) => ({
  idx: f.idx,
  digest: f.digest,
  productId: f.productId,
  isBuy: f.baseX18 > 0n,
  sizeX18: abs(f.baseX18),
  priceX18: f.baseX18 === 0n ? null : abs(div(f.quoteX18 + f.feeX18, f.baseX18)),
  feeX18: f.feeX18,
  isTaker: f.isTaker,
  timeMs: f.time * 1000,
});
