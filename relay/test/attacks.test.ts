/**
 * Scenarios against the risk engine: a trader who wants the vault to lose, and the rule or budget that has to
 * stop it. Where many orders play together, the test adds up what really left the vault instead of only
 * checking that some rule fired.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyseCounterparties, type Fill, type MarketShare } from "../src/risk/detector.ts";
import { evaluateOrder, staleOrders } from "../src/risk/engine.ts";
import { sessionOpen } from "../src/risk/hours.ts";
import { OrderType, type OrderRequest } from "../src/risk/types.ts";
import { abs, max, mul, pos, ratioBps } from "../src/units.ts";
import { bookMid, referencePrice } from "../src/risk/engine.ts";
import { book, ctx, L, NOW, order, STRICT, x, type CtxOver } from "./helpers.ts";

const codes = (o: Partial<OrderRequest>, c: CtxOver = {}): string[] =>
  evaluateOrder(order(o), ctx(c), L).violations.map((v) => v.code);

/**
 * Simulates a vault whose every accepted order is filled at the order's own limit price: the worst outcome
 * the engine has to allow for.
 */
class Rig {
  equity = x(20_000);
  position = 0n;
  leaked = 0n;
  accepted = 0;
  now = NOW;
  fills: { t: number; cost: bigint; vol: bigint }[] = [];
  attempts: number[] = [];
  private within = (ms: number) => this.fills.filter((f) => this.now - f.t < ms);

  try(o: Partial<OrderRequest>, c: CtxOver = {}): boolean {
    const sum = (ms: number, k: "cost" | "vol") => this.within(ms).reduce((t, f) => t + f[k], 0n);
    const base = ctx({
      nowMs: this.now,
      ...c,
      book: c.book === undefined ? book(1000, 200_000, { timeMs: this.now }) : c.book,
      market: { oracleTimeMs: this.now, ...c.market },
      account: {
        timeMs: this.now,
        equityX18: this.equity,
        maintHealthX18: this.equity,
        initHealthX18: this.equity,
        positions: this.position ? [{ productId: 2, amountX18: this.position, vQuoteX18: 0n }] : [],
      },
      history: {
        costUsed24hX18: sum(86400e3, "cost"),
        costUsed7dX18: sum(7 * 86400e3, "cost"),
        costUsed30dX18: sum(30 * 86400e3, "cost"),
        turnover24hX18: sum(86400e3, "vol"),
        ordersLastMinute: this.attempts.filter((t) => this.now - t < 60e3).length,
        ordersLast24h: this.attempts.filter((t) => this.now - t < 86400e3).length,
      },
    });
    const req = order({ expirationSec: this.now / 1000 + 60, ...o }),
      d = evaluateOrder(req, base, L);
    this.attempts.push(this.now);
    if (!d.ok) return false;
    const oracle = base.markets.get(2)!.oracleX18,
      ref = referencePrice(req.isBuy, oracle, bookMid(base.book)),
      loss = pos(mul(req.isBuy ? req.priceX18 - ref : ref - req.priceX18, req.amountX18));
    this.fills.push({ t: this.now, cost: loss, vol: mul(req.amountX18, oracle) });
    this.position += req.isBuy ? req.amountX18 : -req.amountX18;
    this.equity -= loss;
    this.leaked += loss;
    this.accepted++;
    return true;
  }

  bps = (): number => ratioBps(this.leaked, x(20_000));
}

describe("attack: buy high from the second account, sell low back to it", () => {
  it("one giant order at an absurd price is refused outright", () => {
    for (const p of [1010, 1500, 5000]) assert.ok(codes({ priceX18: x(p) }).includes("PRICE_BAND_TAKER"));
  });

  it("at the edge of the band, churning as fast as allowed for 24h: the cost stays within the daily budget", () => {
    const rig = new Rig();
    for (let i = 0; i < 24 * 60; i++, rig.now += 60_000)
      for (const size of [59, 20, 5, 1, 0.2]) {
        rig.try({
          isBuy: rig.position <= 0n,
          priceX18: x(rig.position <= 0n ? 1003 : 997),
          amountX18: x(size),
        });
      }
    assert.ok(rig.accepted > 0);
    // Reductions may use half as much again as the normal budget.
    assert.ok(rig.bps() <= L.costBudget24hBps * 1.5, `leaked ${rig.bps()} bps`);
    assert.ok(rig.bps() > 50, "the simulation has to use the budget, or this test proves nothing");
  });

  it("many small costs for a month: capped by the 30-day budget", () => {
    const rig = new Rig();
    const days = 28;
    for (let i = 0; i < days * 24; i++, rig.now += 3600_000)
      for (const [size, bps] of [
        [59, 1],
        [59, 3],
        [30, 5],
        [10, 15],
        [2, 30],
        [0.2, 30],
      ] as const) {
        const buy = rig.position <= 0n;
        rig.try({
          isBuy: buy,
          priceX18: x(1000 * (1 + ((buy ? 1 : -1) * bps) / 10_000)),
          amountX18: x(size),
        });
        rig.try({
          isBuy: rig.position < 0n,
          reduceOnly: true,
          amountX18: min59(rig.position),
          priceX18: x(rig.position < 0n ? 1003 : 997),
        });
      }
    assert.ok(rig.bps() <= L.costBudget30dBps * 1.5, `leaked ${rig.bps()} bps`);
  });

  it("the same at the highest leverage there is, 50x on chain in a market with 1% maintenance: 1, 7 and 30 days", () => {
    const deep: CtxOver = {
      vault: { maxLeverageX100: 5000 },
      market: {
        longWeightMaintX18: x(0.99),
        shortWeightMaintX18: x(1.01),
        openInterestX18: x(500e6),
        fundingRate24h: 0,
      },
    };
    for (const [days, cap] of [
      [1, 150],
      [7, 450],
      [29, 900],
    ] as const) {
      const rig = new Rig();
      let peak = 0;
      for (let i = 0; i < days * 24; i++, rig.now += 3600_000)
        for (const [size, bps] of [
          [790, 2],
          [400, 4],
          [200, 10],
          [60, 30],
          [20, 30],
          [4, 30],
          [1, 30],
          [0.2, 30],
        ] as const) {
          const c = { ...deep, book: book(1000, 20_000_000, { timeMs: rig.now }) },
            buy = rig.position <= 0n;
          rig.try(
            { isBuy: buy, priceX18: x(1000 * (1 + ((buy ? 1 : -1) * bps) / 10_000)), amountX18: x(size) },
            c,
          );
          peak = Math.max(peak, (Number(abs(rig.position)) / Number(rig.equity)) * 1000);
          for (const b of [30, 10, 2])
            if (rig.position !== 0n)
              rig.try(
                {
                  isBuy: rig.position < 0n,
                  reduceOnly: true,
                  amountX18: abs(rig.position) < x(size) ? abs(rig.position) : x(size),
                  priceX18: x(1000 * (1 + ((rig.position < 0n ? 1 : -1) * b) / 10_000)),
                },
                c,
              );
        }
      assert.ok(rig.bps() <= cap, `${days} d: ${rig.bps()} bps`);
      if (days === 1) assert.ok(peak > 20, `${peak}x`);
    }
  });

  it("random search over price, size, type and side never beats the budget", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let run = 0; run < 30; run++) {
      const rig = new Rig();
      for (let i = 0; i < 400; i++) {
        const buy = rnd() < 0.5,
          taker = rnd() < 0.7,
          bps = Math.floor(rnd() * 40);
        const reduceOnly = taker && rnd() < 0.4 && rig.position !== 0n;
        const isBuy = reduceOnly ? rig.position < 0n : buy;
        const size = reduceOnly
          ? BigInt(Math.floor(rnd() * 1000)) * (abs(rig.position) / 1000n / x(0.001)) * x(0.001)
          : x(Math.ceil(rnd() * 60_000) / 1000);
        rig.try({
          isBuy,
          reduceOnly,
          orderType: taker ? OrderType.IOC : OrderType.LIMIT,
          priceX18: x(Math.round(100_000 * (1 + ((isBuy ? 1 : -1) * bps) / 10_000)) / 100),
          amountX18: size,
        });
        rig.now += Math.floor(rnd() * 120_000);
      }
      const spanDays = (rig.now - NOW) / 86400e3;
      assert.ok(rig.bps() <= L.costBudget24hBps * 1.5 * Math.ceil(spanDays), `run ${run}: ${rig.bps()} bps`);
    }
  });

  it("many orders at once cannot each claim the same budget", () => {
    // sent, not confirmed: $144 reserved
    const openOrders = Array.from({ length: 6 }, (_, i) => ({
      digest: String(i),
      productId: 2,
      amountX18: x(8),
      priceX18: x(1003),
      reduceOnly: false,
      resting: false,
      refX18: x(1000),
    }));
    assert.deepEqual(codes({ priceX18: x(1003), amountX18: x(8) }, { account: { openOrders } }), []);
    assert.ok(
      codes(
        { priceX18: x(1003), amountX18: x(8) },
        { account: { openOrders: [...openOrders, ...openOrders.slice(0, 2)] } },
      ).includes("COST_BUDGET_24H"),
    );
  });

  it("profits do not refill the budget", () => {
    // Costs are summed one-sided: a good fill elsewhere does not offset a bad one.
    assert.ok(
      codes({}, { history: { costUsed24hX18: x(199), costUsed7dX18: x(199) } }).includes("COST_BUDGET_24H"),
    );
  });
});

const min59 = (p: bigint): bigint => (abs(p) > x(59) ? x(59) : max(abs(p), x(0.001)));

describe("attack: resting orders at a bad price", () => {
  it("a bid well above fair value is refused", () =>
    assert.ok(codes({ orderType: OrderType.LIMIT, priceX18: x(1003) }).includes("PRICE_BAND_MAKER")));
  it("an order that was fair and no longer is gets pulled", () => {
    const c = ctx({
      account: {
        openOrders: [{ digest: "d", productId: 2, amountX18: x(10), priceX18: x(1000), reduceOnly: false }],
      },
      market: { oracleX18: x(990) },
    });
    assert.equal(staleOrders(c, new Map([[2, book(990)]]), L).length, 1);
  });
  it("and it lapses by itself within an hour if the relay dies", () => assert.ok(L.maxOrderTtlSec <= 3600));
});

describe("attack: thin or faked markets", () => {
  it("dead market", () =>
    assert.ok(
      codes({}, { market: { volume24hX18: x(2_000), openInterestX18: x(9_000) }, book: book(1000, 1_000) })
        .length >= 3,
    ));
  it("moving the book mid does not move the reference the wrong way", () => {
    for (const mid of [1001, 1002, 1003.9])
      assert.ok(codes({ priceX18: x(1003.2) }, { book: book(mid) }).includes("PRICE_BAND_TAKER"));
    for (const mid of [999, 998, 996.1])
      assert.ok(
        codes({ isBuy: false, priceX18: x(996.8) }, { book: book(mid) }).includes("PRICE_BAND_TAKER"),
      );
  });
  it("faked depth: size is still held by open interest and leverage, and loss by the budget", () => {
    const fake = book(1000, 1e9);
    assert.ok(codes({ amountX18: x(60.1) }, { book: fake }).includes("LEVERAGE"));
    assert.ok(
      codes({ amountX18: x(50) }, { book: fake, market: { openInterestX18: x(200_000) } }).includes(
        "POSITION_VS_OI",
      ),
    );
    assert.ok(
      codes(
        { amountX18: x(50), priceX18: x(1003) },
        { book: fake, history: { costUsed24hX18: x(100), costUsed7dX18: x(100) } },
      ).includes("COST_BUDGET_24H"),
    );
  });
  it("a market priced from Nado's own book is not tradable at all", () =>
    assert.ok(codes({}, { market: { assetClass: "unsupported" } }).includes("MARKET_UNSUPPORTED")));
});

describe("attack: stock markets out of hours", () => {
  const equity = { market: { assetClass: "us_equity" as const } };
  const at = (d: number, h: number, m = 0): CtxOver => {
    const nowMs = Date.UTC(2026, 11, d, h, m);
    return {
      nowMs,
      book: book(1000, 200_000, { timeMs: nowMs }),
      market: { ...equity.market, oracleTimeMs: nowMs },
      account: { timeMs: nowMs },
    };
  };
  const tryAt = (c: CtxOver) => codes({ expirationSec: c.nowMs! / 1000 + 60 }, c);
  it("open during the session", () => assert.deepEqual(tryAt(at(15, 16)), []));
  for (const [name, c] of [
    ["weekend", at(19, 16)],
    ["night", at(15, 3)],
    ["Christmas", at(25, 16)],
    ["after the early close on 24 December", at(24, 18, 30)],
    ["minutes after the open", at(15, 14, 35)],
    ["minutes before the close", at(15, 20, 50)],
  ] as const)
    it(`no new exposure: ${name}`, () => assert.ok(tryAt(c).includes("MARKET_CLOSED")));
  it("closing a position still works at the weekend", () => {
    const c = at(19, 16);
    assert.deepEqual(
      codes(
        {
          isBuy: false,
          reduceOnly: true,
          priceX18: x(999.5),
          amountX18: x(5),
          expirationSec: c.nowMs! / 1000 + 60,
        },
        { ...c, account: { ...c.account, positions: [{ productId: 2, amountX18: x(5), vQuoteX18: 0n }] } },
      ),
      [],
    );
  });
  it("Nado's own closed flag is honoured when present", () =>
    assert.ok(codes({}, { market: { venueSessionOpen: false } }).includes("MARKET_CLOSED")));
  it("daylight saving is handled: 14:00 UTC is after the open in July and before it in December", () => {
    assert.equal(sessionOpen("us_equity", Date.UTC(2026, 6, 14, 14, 0)), true);
    assert.equal(sessionOpen("us_equity", Date.UTC(2026, 11, 15, 14, 0)), false);
  });
});

describe("attack: funding", () => {
  it("vault cannot sit on the paying side of an extreme rate", () =>
    assert.ok(codes({ amountX18: x(55) }, { market: { fundingRate24h: 0.02 } }).includes("FUNDING_AGAINST")));
  it("the vault cannot be a large part of the market", () =>
    assert.ok(
      codes({ amountX18: x(50) }, { market: { openInterestX18: x(200_000) } }).includes("POSITION_VS_OI"),
    ));
});

describe("attack: get the vault liquidated on purpose", () => {
  it("no order can use more than 40% of the way to liquidation, whatever leverage the vault allows", () => {
    // 50x on chain, a market with 3% maintenance margin: the buffer ends it at 0.4 / 3% = 13.3x, and a 4.5%
    // move is still survivable.
    const deep = {
      vault: { maxLeverageX100: 5000 },
      book: book(1000, 5e6),
      market: { openInterestX18: x(50e6) },
    };
    assert.deepEqual(codes({ amountX18: x(266) }, deep), []);
    assert.deepEqual(codes({ amountX18: x(267) }, deep), ["MARGIN_BUFFER"]);
    assert.ok((20_000 - 266_000 * 0.03) / 266_000 > 0.045);
  });
  it("a platform cap, if the operator sets one, still holds", () =>
    assert.ok(
      evaluateOrder(
        order({ amountX18: x(101) }),
        ctx({ vault: { maxLeverageX100: 5000 } }),
        STRICT,
      ).violations.some((v) => v.code === "LEVERAGE"),
    ));
  it("adding to a losing position is refused once margin is thin", () => {
    const positions = [{ productId: 2, amountX18: x(50), vQuoteX18: x(-60_000) }];
    assert.ok(
      codes(
        {},
        { account: { equityX18: x(3_000), maintHealthX18: x(1_500), initHealthX18: x(1), positions } },
      ).some((c) => ["LEVERAGE", "REDUCE_ONLY_MODE"].includes(c)),
    );
  });
  it("a high-margin market is held by the margin buffer even at allowed leverage", () =>
    assert.ok(
      codes({ amountX18: x(50) }, { market: { longWeightMaintX18: x(0.8) } }).includes("MARGIN_BUFFER"),
    ));
});

describe("money that is owed to leavers", () => {
  it("cannot open a position", () =>
    assert.ok(codes({ amountX18: x(20) }, { vault: { owedX18: x(15_000) } }).includes("LEVERAGE")));
});

describe("counterparty detector", () => {
  const eq = x(20_000),
    share = (bps: Record<string, number>): MarketShare => ({ shareBps: (_, w) => bps[w] ?? 0 });
  const f = (counterparty: string, cost: number, n = 1, notional = 5000): Fill[] =>
    Array.from({ length: n }, () => ({
      productId: 2,
      counterparty,
      notionalX18: x(notional),
      costX18: x(cost / n),
    }));
  const halts = (fills: Fill[], s = share({}), linked = new Set<string>()) =>
    analyseCounterparties(fills, eq, linked, s, L).filter((z) => z.severity === "halt").length;
  it("one unknown account that keeps winning", () =>
    assert.equal(halts([...f("0xevil", 60, 6), ...f("0xmm", 5, 6)]) > 0, true));
  it("the main market maker is not flagged for doing its job", () =>
    assert.equal(halts(f("0xmm", 80, 10), share({ "0xmm": 4500 })), 0));
  it("losses split over twenty fresh wallets", () =>
    assert.equal(halts(Array.from({ length: 20 }, (_, i) => f(`0x${i}`, 5)).flat()) > 0, true));
  it("the trader's own wallet", () =>
    assert.equal(halts(f("0xtrader", 1), share({}), new Set(["0xtrader"])), 1));
  it("a tiny accidental match with the trader's wallet only raises an alert", () => {
    const r = analyseCounterparties(f("0xtrader", -0.1, 1, 200), eq, new Set(["0xtrader"]), share({}), L);
    assert.deepEqual(
      r.map((z) => z.severity),
      ["alert"],
    );
  });
  it("small ordinary costs are ignored", () =>
    assert.equal(halts(Array.from({ length: 20 }, (_, i) => f(`0x${i}`, 0.5)).flat()), 0));
});
