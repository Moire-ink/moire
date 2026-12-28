import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeMode,
  evaluateOrder,
  simulateTake,
  staleOrders,
  withoutOwn,
  worstExposure,
} from "../src/risk/engine.ts";
import { OrderType, type OrderRequest } from "../src/risk/types.ts";
import { book, ctx, L, market, NOW, open, order, STRICT, x, type CtxOver } from "./helpers.ts";

const codes = (o: Partial<OrderRequest> = {}, c: CtxOver = {}, l = L): string[] =>
  evaluateOrder(order(o), ctx(c), l).violations.map((v) => v.code);

const refused = (code: string, o: Partial<OrderRequest> = {}, c: CtxOver = {}, l = L): void => {
  const got = codes(o, c, l);
  assert.ok(got.includes(code), `expected ${code}, got [${got}]`);
};

const accepted = (o: Partial<OrderRequest> = {}, c: CtxOver = {}): void => assert.deepEqual(codes(o, c), []);

const long = (n: number) => ({
  account: { positions: [{ productId: 2, amountX18: x(n), vQuoteX18: x(-n * 1000) }] },
});

const reduce = (over: Partial<OrderRequest> = {}): Partial<OrderRequest> => ({
  isBuy: false,
  reduceOnly: true,
  priceX18: x(999.5),
  amountX18: x(5),
  ...over,
});

describe("ordinary trading passes", () => {
  it("IOC buy and sell near the price", () => {
    accepted();
    accepted({ isBuy: false, priceX18: x(999.5) });
  });
  it("resting bid below the market", () => accepted({ orderType: OrderType.POST_ONLY, priceX18: x(999) }));
  it("reduce-only close", () => accepted(reduce(), long(10)));
  it("reports metrics", () => {
    const m = evaluateOrder(order(), ctx(), L).metrics;
    assert.equal(m.worstCaseCostX18, x(5)); // 10 units, 0.5 over the oracle
    assert.equal(m.leverageAfterX100, 50); // $10k on $20k
    assert.equal(m.referencePriceX18, x(1000));
  });
});

describe("who may trade", () => {
  it("kill switch", () => refused("KILL_SWITCH", {}, { controls: { killSwitch: true } }));
  it("kill switch also stops trader reductions", () =>
    refused("KILL_SWITCH", reduce(), { ...long(10), controls: { killSwitch: true } }));
  for (const k of ["adminHalt", "counterpartyFlag", "unexpectedSigner"] as const)
    it(`${k} halts even reductions`, () =>
      refused("VAULT_HALTED", reduce(), { ...long(10), controls: { [k]: true } }));
  for (const status of ["Setup", "Closed"] as const)
    it(`status ${status}`, () => refused("VAULT_NOT_ACTIVE", {}, { vault: { status } }));
});

describe("reduce-only mode", () => {
  const cases: [string, string, CtxOver][] = [
    ["closing", "VAULT_CLOSING", { vault: { status: "Closing" } }],
    [
      "unpaid redemptions",
      "PENDING_REDEMPTION",
      { vault: { owedX18: x(5000) }, account: { withdrawableX18: x(4999) } },
    ],
    ["near the drawdown stop", "DRAWDOWN", { history: { drawdownBps: 2700 } }],
    ["cost budget used", "COST_BUDGET", { history: { costUsed24hX18: x(200) } }],
    ["foreign activity", "NOT_TRADED_FROM_RELAY", { controls: { foreignActivity: true } }],
    ["isolated position", "ISOLATED_POSITION", { account: { hasIsolated: true } }],
    [
      "margin nearly used",
      "MARGIN_HIGH",
      {
        account: { maintHealthX18: x(8000), positions: [{ productId: 2, amountX18: x(10), vQuoteX18: 0n }] },
      },
    ],
  ];
  for (const [name, code, c] of cases)
    it(name, () => {
      const m = computeMode(ctx(c), L);
      assert.equal(m.mode, "reduce_only");
      assert.ok(m.reasons.some((r) => r.code === code));
      refused("REDUCE_ONLY_MODE", {}, c);
    });
  it("daily loss, only if the operator sets such a limit", () => {
    const c = { history: { dailyLossBps: 800 } };
    refused("REDUCE_ONLY_MODE", {}, c, STRICT);
    assert.equal(computeMode(ctx(c), STRICT).reasons[0]!.code, "DAILY_LOSS");
    accepted({}, c);
  });
  it("still lets the trader reduce", () => accepted(reduce(), { ...long(10), vault: { status: "Closing" } }));
  it("a redemption the vault can already pay does not stop trading", () =>
    accepted({}, { vault: { owedX18: x(5000) } }));
  it("zero max drawdown means no drawdown stop", () =>
    assert.equal(
      computeMode(ctx({ vault: { maxDrawdownBps: 0 }, history: { drawdownBps: 9999 } }), L).mode,
      "normal",
    ));
});

describe("order shape", () => {
  it("price increment", () => refused("BAD_PRICE_INCREMENT", { priceX18: x(1000.005) }));
  it("size increment", () => refused("BAD_SIZE_INCREMENT", { amountX18: x(10.0005) }));
  it("zero size", () => refused("BAD_SIZE_INCREMENT", { amountX18: 0n }));
  it("minimum notional", () => refused("BELOW_MIN_NOTIONAL", { amountX18: x(0.05) }));
  it("expiry in the past", () => refused("BAD_EXPIRATION", { expirationSec: NOW / 1000 - 1 }));
  it("expiry too far (dead man's switch)", () =>
    refused("BAD_EXPIRATION", { expirationSec: NOW / 1000 + L.maxOrderTtlSec + 1 }));
  it("reduce-only must be IOC or FOK", () =>
    refused("REDUCE_ONLY_TYPE", reduce({ orderType: OrderType.LIMIT }), long(10)));
  it("reduce-only without a position", () => refused("REDUCE_ONLY_DIRECTION", reduce()));
  it("reduce-only in the wrong direction", () =>
    refused("REDUCE_ONLY_DIRECTION", { reduceOnly: true }, long(10)));
  it("reduce-only larger than the position", () =>
    refused("REDUCE_ONLY_DIRECTION", reduce({ amountX18: x(11) }), long(10)));
  it("unknown market", () => refused("MARKET_NOT_ALLOWED", { productId: 99 }));
});

describe("stale data is refused", () => {
  it("oracle", () => refused("STALE_ORACLE", {}, { market: { oracleTimeMs: NOW - 61_000 } }));
  it("oracle sources that disagree arrive with time 0", () =>
    refused("STALE_ORACLE", {}, { market: { oracleTimeMs: 0 } }));
  it("no oracle", () => refused("STALE_ORACLE", {}, { market: { oracleX18: 0n } }));
  it("book", () => refused("STALE_BOOK", {}, { book: book(1000, 200_000, { timeMs: NOW - 11_000 }) }));
  it("no book", () => refused("STALE_BOOK", {}, { book: null }));
  it("account", () => refused("STALE_ACCOUNT", {}, { account: { timeMs: NOW - 11_000 } }));
  it("a position with no market data blocks new exposure", () =>
    refused(
      "STALE_ACCOUNT",
      {},
      { account: { positions: [{ productId: 77, amountX18: x(1), vQuoteX18: 0n }] } },
    ));
  it("staleness also blocks reductions", () =>
    refused("STALE_ORACLE", reduce(), { ...long(10), market: { oracleTimeMs: NOW - 61_000 } }));
});

describe("market quality", () => {
  it("not in the vault's list", () => refused("MARKET_NOT_ALLOWED", {}, { vault: { allowedProducts: [4] } }));
  it("spot", () => refused("MARKET_NOT_PERP", {}, { market: { type: "spot" } }));
  for (const s of ["reduce_only", "post_only", "not_tradable", "soft_reduce_only"])
    it(`status ${s}`, () => refused("MARKET_STATUS", {}, { market: { tradingStatus: s } }));
  it("isolated only", () => refused("MARKET_ISOLATED_ONLY", {}, { market: { isolatedOnly: true } }));
  it("unclassified price source", () =>
    refused("MARKET_UNSUPPORTED", {}, { market: { assetClass: "unsupported" } }));
  // With small positions in thin markets switched off; test/thin.test.ts has the other case.
  const OFF = { ...L, thinMarkets: 0 };
  it("low volume", () => refused("ILLIQUID_VOLUME", {}, { market: { volume24hX18: x(99_999) } }, OFF));
  it("low open interest", () => refused("ILLIQUID_OI", {}, { market: { openInterestX18: x(99_999) } }, OFF));
  it("thin on one side only", () => {
    const b = book();
    refused("ILLIQUID_DEPTH", {}, { book: { ...b, bids: b.bids.map(([p]) => [p, x(5)] as const) } }, OFF);
  });
  it("empty side", () => refused("ILLIQUID_DEPTH", {}, { book: { ...book(), bids: [] } }));
  it("wide spread", () => {
    const b = book();
    refused("SPREAD_TOO_WIDE", {}, { book: { ...b, bids: b.bids.slice(3), asks: b.asks.slice(3) } }, OFF);
  });
  it("book far from the oracle", () =>
    refused("PRICE_DISLOCATED", { priceX18: x(1000) }, { book: book(1005) }));
  it("thin or closed markets can still be left", () =>
    accepted(reduce(), {
      ...long(10),
      market: { volume24hX18: 0n, openInterestX18: 0n, tradingStatus: "reduce_only" },
    }));
  it("a market dropped from the vault's list can still be left", () =>
    accepted(reduce(), { ...long(10), vault: { allowedProducts: [] } }));
});

describe("size", () => {
  it("against nearby depth", () =>
    refused("ORDER_VS_DEPTH", { amountX18: x(55) }, { book: book(1000, 40_000) }));
  it("position against depth", () =>
    refused(
      "POSITION_VS_DEPTH",
      { amountX18: x(10) },
      {
        account: {
          equityX18: x(1e6),
          maintHealthX18: x(1e6),
          initHealthX18: x(1e6),
          positions: [{ productId: 2, amountX18: x(995), vQuoteX18: 0n }],
        },
      },
    ));
  it("position against open interest", () =>
    refused("POSITION_VS_OI", { amountX18: x(25) }, { market: { openInterestX18: x(120_000) } }));
  it("leverage: exactly 3.00x passes, one step more does not", () => {
    accepted({ amountX18: x(60) });
    refused("LEVERAGE", { amountX18: x(60.001) });
  });
  it("leverage counts resting orders that may fill", () =>
    refused(
      "LEVERAGE",
      {},
      {
        account: {
          openOrders: [{ digest: "a", productId: 2, amountX18: x(51), priceX18: x(999), reduceOnly: false }],
        },
      },
    ));
  it("leverage counts other markets", () =>
    refused(
      "LEVERAGE",
      {},
      {
        markets: [market(), market({ productId: 4, oracleX18: x(100) })],
        account: { positions: [{ productId: 4, amountX18: x(-510), vQuoteX18: 0n }] },
      },
    ));
  it("leverage is measured after money owed to redemptions", () =>
    refused("LEVERAGE", { amountX18: x(10) }, { vault: { owedX18: x(17_000) } }));
  it("a platform cap, if set, beats a looser vault setting", () =>
    refused("LEVERAGE", { amountX18: x(101) }, { vault: { maxLeverageX100: 5000 } }, STRICT));
  it("without one the vault's own limit applies, and the margin buffer above it", () => {
    accepted({ amountX18: x(101) }, { vault: { maxLeverageX100: 5000 } });
    refused(
      "MARGIN_BUFFER",
      { amountX18: x(270) },
      { vault: { maxLeverageX100: 5000 }, book: book(1000, 5e6), market: { openInterestX18: x(50e6) } },
    );
  });
  it("margin buffer", () =>
    refused("MARGIN_BUFFER", { amountX18: x(40) }, { market: { longWeightMaintX18: x(0.79) } }));
  it("limits follow equity and depth, with no vault-size ceiling: a $5M vault in a deep book", () => {
    const rich = { equityX18: x(5e6), maintHealthX18: x(5e6), initHealthX18: x(5e6) };
    accepted(
      { amountX18: x(5000) },
      {
        account: rich,
        book: book(1000, 10_000_000),
        market: { openInterestX18: x(500e6), volume24hX18: x(5e9) },
      },
    );
    refused("ORDER_VS_DEPTH", { amountX18: x(5000) }, { account: rich });
  });
  it("own resting orders do not count as depth", () => {
    const own = open({
      digest: "a",
      productId: 2,
      amountX18: x(-100),
      priceX18: x(1000.1),
      reduceOnly: false,
    });
    const b = withoutOwn(book(1000, 150_000), [own]);
    assert.equal(b.asks[0]![1], book(1000, 150_000).asks[0]![1] - x(100));
  });
});

describe("price", () => {
  it("IOC buy too high", () => refused("PRICE_BAND_TAKER", { priceX18: x(1003.01) }));
  it("IOC sell too low", () => refused("PRICE_BAND_TAKER", { isBuy: false, priceX18: x(996.99) }));
  it("a far better price is fine", () => {
    accepted({ priceX18: x(900) });
    accepted({ isBuy: false, priceX18: x(1100) });
  });
  it("orders that can rest get the tight band", () => {
    for (const orderType of [OrderType.LIMIT, OrderType.POST_ONLY])
      refused("PRICE_BAND_MAKER", { orderType, priceX18: x(1001.01) });
  });
  it("pushing the mid up does not loosen a buy", () =>
    refused("PRICE_BAND_TAKER", { priceX18: x(1003.5) }, { book: book(1003) }));
  it("pushing the mid down does not loosen a sell", () =>
    refused("PRICE_BAND_TAKER", { isBuy: false, priceX18: x(996.5) }, { book: book(997) }));
  it("slippage through the visible book", () =>
    refused(
      "SLIPPAGE",
      { priceX18: x(1003), amountX18: x(50) },
      {
        book: {
          ...book(),
          asks: [
            [x(1000.1), x(1)],
            [x(1002.5), x(500)],
          ],
        },
      },
    ));
  it("the band applies to reductions too", () =>
    refused("PRICE_BAND_TAKER", reduce({ priceX18: x(990) }), long(10)));
  it("crossing the vault's own order", () =>
    refused(
      "SELF_CROSS",
      {},
      {
        account: {
          openOrders: [
            { digest: "a", productId: 2, amountX18: x(-1), priceX18: x(1000.4), reduceOnly: false },
          ],
        },
      },
    ));
});

describe("funding", () => {
  it("long paying heavy funding", () =>
    refused("FUNDING_AGAINST", { amountX18: x(10) }, { market: { fundingRate24h: 0.0101 } }));
  it("short paying when the rate is negative", () =>
    refused(
      "FUNDING_AGAINST",
      { isBuy: false, priceX18: x(999.5) },
      { market: { fundingRate24h: -0.0101 } },
    ));
  it("receiving funding is fine", () =>
    accepted({ isBuy: false, priceX18: x(999.5) }, { market: { fundingRate24h: 0.0101 } }));
});

describe("running totals", () => {
  it("24h cost budget", () =>
    refused("COST_BUDGET_24H", {}, { history: { costUsed24hX18: x(196), costUsed7dX18: x(196) } }));
  it("7-day cost budget", () => refused("COST_BUDGET_7D", {}, { history: { costUsed7dX18: x(596) } }));
  it("30-day cost budget", () => refused("COST_BUDGET_30D", {}, { history: { costUsed30dX18: x(1196) } }));
  it("resting orders reserve budget", () =>
    refused(
      "COST_BUDGET_24H",
      {},
      {
        account: {
          openOrders: [
            { digest: "a", productId: 2, amountX18: x(20), priceX18: x(1009.9), reduceOnly: false },
          ],
        },
      },
    ));
  it("a price at or better than the oracle costs nothing, so an exhausted vault can still reduce", () =>
    accepted(reduce({ priceX18: x(1000) }), {
      ...long(10),
      history: { costUsed24hX18: x(5000), costUsed7dX18: x(5000) },
    }));
  it("reductions get extra room, but not endless", () => {
    const h = (n: number) => ({ ...long(10), history: { costUsed24hX18: x(n), costUsed7dX18: x(n) } });
    accepted(reduce(), h(250));
    refused("COST_BUDGET_24H", reduce(), h(299));
  });
  it("turnover", () => {
    const c = { history: { turnover24hX18: x(395_000) } };
    refused("TURNOVER_24H", {}, c, STRICT);
    accepted({}, c);
  });
  it("orders per minute", () => refused("ORDER_RATE_MINUTE", {}, { history: { ordersLastMinute: 20 } }));
  it("orders per day", () => refused("ORDER_RATE_DAY", {}, { history: { ordersLast24h: 500 } }));
  it("daily order count never blocks an exit", () =>
    accepted(reduce(), { ...long(10), history: { ordersLast24h: 5000 } }));
  it("resting order count", () =>
    refused(
      "OPEN_ORDER_COUNT",
      { orderType: OrderType.POST_ONLY, priceX18: x(999) },
      {
        account: {
          openOrders: Array.from({ length: 20 }, (_, i) => ({
            digest: String(i),
            productId: 2,
            amountX18: x(0.1),
            priceX18: x(990),
            reduceOnly: false,
          })),
        },
      },
    ));
});

describe("helpers", () => {
  it("worst exposure takes each side on its own", () => {
    const o = (n: number) =>
      open({ digest: "", productId: 2, amountX18: x(n), priceX18: x(1), reduceOnly: false });
    assert.deepEqual(worstExposure(x(5), [o(3), o(-10)]), { long: x(8), short: x(-5), abs: x(8) });
  });
  it("simulated take stops at the limit price", () =>
    assert.equal(simulateTake(book().asks, true, x(1000.1), x(1e6)).filled, book().asks[0]![1]));
});

describe("resting orders are pulled", () => {
  const resting = (price: number, amount = 1) => ({
    account: {
      openOrders: [
        { digest: "d", productId: 2, amountX18: x(amount), priceX18: x(price), reduceOnly: false },
      ],
    },
  });
  const pulled = (c: CtxOver) => staleOrders(ctx(c), new Map([[2, book()]]), L).length;
  it("kept while the price is fair", () => assert.equal(pulled(resting(999)), 0));
  it("when the market moved through a bid", () => assert.equal(pulled(resting(1002)), 1));
  it("when the market moved through an offer", () => assert.equal(pulled(resting(998, -1)), 1));
  it("when the vault may only reduce", () =>
    assert.equal(pulled({ ...resting(999), vault: { status: "Closing" } }), 1));
  it("on kill", () => assert.equal(pulled({ ...resting(999), controls: { killSwitch: true } }), 1));
  it("when the oracle goes silent", () =>
    assert.equal(pulled({ ...resting(999), market: { oracleTimeMs: NOW - 61_000 } }), 1));
  it("when the underlying market closes", () =>
    assert.equal(
      pulled({ ...resting(999), market: { assetClass: "us_equity" }, nowMs: Date.UTC(2026, 11, 15, 22, 0) }),
      1,
    ));
});
