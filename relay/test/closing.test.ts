/**
 * A position can be closed for as long as the vault's budget for bad prices has something left, whatever its
 * leverage. The budget itself does not grow by it.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import type { TriggerRow } from "../src/db.ts";
import { setLogSink } from "../src/log.ts";
import { NOTHING, type ConditionalIntent } from "../src/messages.ts";
import { affordable, evaluateOrder, onlyCost } from "../src/risk/engine.ts";
import { OrderType, type Level, type OrderRequest, type RiskContext } from "../src/risk/types.ts";
import { abs, applyBps, mul } from "../src/units.ts";
import { FakeNado, rig, VAULT, type Rig } from "./fake.ts";
import { book, ctx, L, order, x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const codes = (o: OrderRequest, c: RiskContext): string[] =>
  evaluateOrder(o, c, L).violations.map((v) => v.code);

/** Long $10,000 at 1000 on this much money. */
const long = (equity: number, over: Parameters<typeof ctx>[0] = {}): RiskContext =>
  ctx({
    ...over,
    account: {
      equityX18: x(equity),
      maintHealthX18: x(equity * 0.9),
      initHealthX18: x(equity * 0.8),
      withdrawableX18: x(equity * 0.5),
      positions: [{ productId: 2, amountX18: x(10) }] as never,
      ...over.account,
    },
  });

const sell = (over: Partial<OrderRequest> = {}): OrderRequest =>
  order({ isBuy: false, reduceOnly: true, priceX18: x(997), ...over });

const bids = (...l: [bps: number, size: number][]): Level[] =>
  l.map(([b, q]) => [x(Math.round(1000 * (1 - b / 10_000) * 100) / 100), x(q)] as const);

const thin = book(1000, 0, { bids: bids([4, 2], [8, 3], [15, 3], [25, 5]), asks: [[x(1000.4), x(100)]] });

describe("an order that the budget does not pay for at its full slippage", () => {
  it("goes at the widest price that is paid for, all of it, where the book takes it there", () => {
    const c = long(1250),
      o = sell();
    assert.deepEqual(codes(o, c), ["COST_BUDGET_24H"]);
    assert.ok(onlyCost(evaluateOrder(o, c, L)));
    const a = affordable(o, c, L)!;
    assert.equal(a.amountX18, x(10));
    assert.equal(a.priceX18, x(998.13), "1.5% of 1250 is 18.75, on 10 contracts 1.875");
    assert.deepEqual(codes(a, c), []);
    const b = affordable(sell({ priceX18: x(999.5) }), long(100), L);
    assert.equal(b!.priceX18, x(999.85));
  });
  it("where the book asks more than that, a part goes, for half of what is left, and never at a worse price than asked for", () => {
    const c = long(1250, { book: thin }),
      a = affordable(sell(), c, L)!;
    assert.ok(a.amountX18 > x(5) && a.amountX18 < x(8), `${a.amountX18}`);
    assert.deepEqual(codes(a, c), []);
    assert.ok(mul(x(1000) - a.priceX18, a.amountX18) <= x(9.375));
    assert.ok(a.priceX18 >= x(997));
    const b = affordable(sell({ priceX18: x(999.5) }), long(300, { book: thin }), L)!;
    assert.ok(b.priceX18 >= x(999.5));
    assert.ok(b.amountX18 <= x(2));
  });
  it("nothing left, nobody in reach, or only crumbs: null", () => {
    const used = (n: number) => ({
      history: { costUsed24hX18: x(n), costUsed7dX18: x(n), costUsed30dX18: x(n) },
    });
    assert.equal(affordable(sell(), long(1250, used(18.75)), L), null);
    assert.equal(
      affordable(sell(), long(1250, { ...used(18.74), book: thin }), L),
      null,
      "a cent buys less than a tenth",
    );
    assert.equal(
      affordable(
        sell(),
        long(1250, { book: book(1000, 0, { bids: bids([35, 100]), asks: [[x(1000.1), x(1)]] }) }),
        L,
      ),
      null,
    );
    assert.equal(affordable(sell(), long(1250, { book: null }), L), null);
  });
  it("the week, the month and what has been sent already count as well", () => {
    const week = affordable(sell(), long(1250, { history: { costUsed7dX18: x(56.25 - 5) } }), L)!;
    assert.equal(week.priceX18, x(999.5));
    const sent = affordable(
      sell(),
      long(1250, {
        account: {
          positions: [{ productId: 2, amountX18: x(10) }] as never,
          equityX18: x(1250),
          openOrders: [
            {
              digest: "a",
              productId: 2,
              amountX18: -x(5),
              priceX18: x(998),
              reduceOnly: true,
              resting: false,
              refX18: x(1000),
            },
          ],
        },
      }),
      L,
    )!;
    assert.equal(sent.priceX18, x(999.13), "10 of 18.75 is spoken for");
  });
  it("turning round, and all or nothing, is never cut into parts, and has the budget it had", () => {
    const c = long(1250, { book: thin });
    assert.equal(affordable(sell({ reduceOnly: false, amountX18: x(20) }), c, L), null);
    assert.equal(affordable(sell({ orderType: OrderType.FOK }), c, L), null);
    const a = affordable(sell({ reduceOnly: false, amountX18: x(20) }), long(1250), L)!;
    assert.equal(a.amountX18, x(20));
    assert.equal(a.priceX18, x(999.38), "1% of 1250 on 20 contracts");
  });
  it("whatever the book: it passes the same checks, costs no more than is left, is no larger and no worse than asked for", () => {
    let seed = 7;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return (seed / 2 ** 31) * n;
    };
    let whole = 0,
      parts = 0,
      none = 0;
    for (let i = 0; i < 2000; i++) {
      const buy = rnd(2) < 1,
        mid = 1000 + rnd(3) - 1.5,
        side = (s: 1 | -1): Level[] => {
          let b = 0;
          return Array.from(
            { length: 1 + Math.floor(rnd(8)) },
            () =>
              [
                x(Math.round(mid * (1 + (s * (b += 0.05 + rnd(9))) / 10_000) * 100) / 100),
                x(Math.round(rnd(6) * 1000) / 1000 + 0.001),
              ] as const,
          );
        },
        equity = 200 + rnd(4000),
        used = rnd(equity * 0.016);
      const c = long(equity, {
        book: book(1000, 0, { bids: side(-1), asks: side(1) }),
        history: { costUsed24hX18: x(used), costUsed7dX18: x(used), costUsed30dX18: x(used) },
      });
      c.account.positions = [{ ...c.account.positions[0]!, amountX18: buy ? -x(10) : x(10) }];
      const d0 = evaluateOrder(sell({ isBuy: buy, priceX18: 1n * x(0.01) }), c, L),
        ref = d0.metrics.referencePriceX18!,
        bps = 1 + Math.floor(rnd(30)),
        p = buy ? ref + applyBps(ref, bps) : ref - applyBps(ref, bps),
        tick = x(0.01),
        o = sell({
          isBuy: buy,
          amountX18: x(1 + Math.floor(rnd(9000)) / 1000),
          priceX18: buy ? p - (p % tick) : p - (p % tick) + tick,
        }),
        d = evaluateOrder(o, c, L);
      if (!onlyCost(d)) continue;
      const a = affordable(o, c, L);
      if (!a) {
        none++;
        continue;
      }
      const got = evaluateOrder(a, c, L);
      assert.ok(got.ok, JSON.stringify(got.violations));
      assert.ok(a.amountX18 > 0n && a.amountX18 <= o.amountX18);
      assert.ok(buy ? a.priceX18 <= o.priceX18 : a.priceX18 >= o.priceX18);
      assert.ok(got.metrics.worstCaseCostX18! + x(used) <= applyBps(x(equity), 150));
      assert.ok(got.metrics.expectedAvgPriceX18, "something trades");
      a.amountX18 === o.amountX18 ? whole++ : parts++;
    }
    assert.ok(whole > 100 && parts > 100 && none > 20, `${whole} ${parts} ${none}`);
  });
});

const LIQUID: [number, number][] = [
    [0.1, 60],
    [1, 60],
    [2, 60],
    [5, 60],
    [10, 60],
    [20, 60],
    [30, 60],
  ],
  THIN: [number, number][] = [
    [4, 2],
    [8, 3],
    [15, 3],
    [25, 5],
    [30, 10],
  ];

const room = (r: Rig): void => {
    (r.client.budget as unknown as { log: unknown[] }).log = [];
  },
  sec = (r: Rig): number => Math.floor(r.service.now() / 1000);

type World = {
  r: Rig;
  nado: FakeNado & { shape: [number, number][] };
  pass: (rounds?: number, ms?: number) => Promise<void>;
  cost: () => bigint;
  size: () => number;
  budget: bigint;
};

/**
 * A vault with a long position of $10,000 at this leverage, in a market where Nado takes 1% of margin, like
 * BTC and ETH. None of its budget is used.
 */
async function world(lev: number, env: Record<string, string> = {}): Promise<World> {
  const nado = new FakeNado(VAULT) as World["nado"],
    inner = nado as unknown as { margin: (rate: bigint) => bigint; fetch: typeof fetch },
    margin = inner.margin,
    ask = inner.fetch;
  nado.shape = LIQUID;
  nado.realBook = true;
  nado.quote = x(10_000 / lev);
  inner.margin = (rate) => margin(rate / 3n);
  inner.fetch = async (...a) =>
    new Response(
      (await (await ask(...a)).text())
        .replaceAll('"970000000000000000"', '"990000000000000000"')
        .replaceAll('"1030000000000000000"', '"1010000000000000000"'),
    );
  nado.levels = (side) =>
    nado.shape.map(([b, q]) => {
      const p = nado.oracle + (nado.oracle * BigInt(Math.round(side * b * 100))) / 1_000_000n,
        tick = x(0.01);
      return [String(p - (p % tick) + (side > 0 && p % tick ? tick : 0n)), String(x(q))];
    });
  const r = rig({
    nado,
    env: {
      RISK_LIMITS_JSON: JSON.stringify({
        ordersPerMinute: 200,
        cpLossBps: 9000,
        rareCpLossBps: 9000,
        cpSoloLossBps: 9000,
      }),
      ...env,
    },
  });
  nado.signers = [r.tradingKey];
  Object.assign(r.chain.snap, {
    maxLeverageX100: 5000,
    maxDrawdownBps: 9000,
    nav: BigInt(Math.round(1e10 / lev)),
  });
  // looked at in every round, also when nothing is open
  const pass = async (rounds = 1, ms = 5000): Promise<void> => {
    for (let i = 0; i < rounds; i++) {
      r.advance(ms);
      room(r);
      const seen = (ms: number): void => {
        const c = r.service.cache.get(VAULT);
        if (c) c.checkedMs = ms;
      };
      seen(r.service.now());
      await r.triggers.tick();
      await r.triggers.idle();
      seen(0);
      await r.tick();
    }
  };
  await r.tick();
  const a = await r.submit({ priceX18: x(1000.05) });
  assert.ok(a.accepted, JSON.stringify(a.accepted ? 0 : a.decision.violations));
  await pass(4, 20_000);
  assert.equal(nado.position, x(10));
  r.db.run("UPDATE fills SET cost='0'");
  nado.executes = [];
  return {
    r,
    nado,
    pass,
    size: () => Number(nado.position) / 1e18,
    cost: () => r.db.fillsSince(VAULT, 0).reduce((t, f) => t + (f.costX18 > 0n ? f.costX18 : 0n), 0n),
    budget: applyBps(nado.equity(), 150),
  };
}

const cond = async ({ r }: World, over: Partial<ConditionalIntent> = {}): Promise<TriggerRow> => {
  const g = await r.signed("ConditionalIntent", {
    productId: 2,
    isBuy: false,
    reduceOnly: true,
    triggerPriceX18: x(998),
    triggerAbove: false,
    trailBps: 0,
    trailX18: 0n,
    amountX18: 0n,
    shareBps: 0,
    limitPriceX18: 0n,
    slippageBps: 30,
    attachedTo: NOTHING,
    expiration: BigInt(sec(r) + 86_400),
    ...over,
  });
  return r.triggers.armConditional(g.message, g.signature);
};

const close = async ({ r }: World, slippageBps = 30, amountX18 = 0n) => {
  const g = await r.signed("CloseIntent", { productId: 2, amountX18, slippageBps });
  return r.service.submitClose(g.message, g.signature);
};

const why = (a: Awaited<ReturnType<typeof close>>): string[] =>
  a.accepted ? [] : a.decision.violations.map((v) => v.code);

const state = ({ r }: World, t: TriggerRow) => {
  const y = r.db.trigger(t.id)!;
  return [y.status, y.reason];
};

describe("in a liquid market everything closes at once, up to the largest leverage there is", () => {
  for (const lev of [3, 5.5, 8, 10, 40])
    it(`${lev}x: stop loss, trailing stop, take profit, close, part, close all, a reduce-only order, turning round`, async () => {
      for (const [over, price] of [
        [{}, 997.5],
        [{ triggerPriceX18: 0n, trailBps: 20 }, 997.5],
        [{ triggerPriceX18: x(1002), triggerAbove: true }, 1002.5],
      ] as const) {
        const w = await world(lev),
          t = await cond(w, over);
        await w.pass();
        w.nado.oracle = x(price);
        await w.pass(2);
        assert.equal(w.size(), 0, `${price} ${state(w, t)}`);
        await w.pass(3);
        assert.deepEqual(state(w, t), ["done", null]);
        assert.ok(w.cost() <= x(0.2), "0.1 bps from the reference");
      }
      {
        const w = await world(lev);
        assert.deepEqual(why(await close(w)), []);
        assert.equal(w.size(), 0);
        assert.ok(w.cost() <= x(0.2));
      }
      {
        const w = await world(lev);
        assert.deepEqual(why(await close(w, 30, x(4))), []);
        assert.equal(w.size(), 6);
        await w.pass(2);
        assert.deepEqual(why(await close(w)), []);
        assert.equal(w.size(), 0);
      }
      {
        const w = await world(lev),
          g = await w.r.signed("CloseAllIntent", { slippageBps: 30, cancelOrders: false }),
          q = await w.r.service.submitCloseAll(g.message, g.signature);
        assert.ok(q[0]!.order);
        assert.equal(w.size(), 0);
      }
      {
        const w = await world(lev);
        assert.deepEqual(why(await w.r.submit({ isBuy: false, reduceOnly: true, priceX18: x(997) })), []);
        assert.equal(w.size(), 0);
      }
      if (lev < 40) {
        const w = await world(lev),
          g = await w.r.signed("ReverseIntent", { productId: 2, slippageBps: 30 });
        assert.deepEqual(why(await w.r.service.submitReverse(g.message, g.signature)), []);
        assert.equal(w.size(), -10);
      }
    });
});

describe("where the book asks for more than the budget has", () => {
  it("a stop closes in parts, each at the book's real price, and the budget is not exceeded", async () => {
    const w = await world(40),
      t = await cond(w);
    await w.pass();
    w.nado.shape = THIN;
    w.nado.oracle = x(997.5);
    const budget = applyBps(w.nado.equity(), 150);
    await w.pass(24);
    const sent = w.nado.executes.filter((e) => e.kind === "place_order").length;
    assert.ok(sent >= 2 && sent < 15, `${sent}`);
    assert.ok(w.size() < 5 && w.size() > 0, `${w.size()}`);
    assert.ok(w.cost() <= budget && w.cost() > (budget * 7n) / 10n, `${w.cost()} of ${budget}`);
    assert.deepEqual(state(w, t), ["working", "COST_BUDGET_24H"]);
    w.nado.shape = LIQUID;
    await w.pass(4);
    assert.equal(w.size(), 0, "a better book, and the little that is left is enough");
    assert.ok(w.cost() <= budget);
  });
  it("a moment in which the oracle is behind does not use up everything", async () => {
    const w = await world(40),
      t = await cond(w);
    await w.pass();
    w.nado.oracle = x(997.5);
    const real = w.nado.levels;
    w.nado.levels = (side) =>
      real(side).map(([p, q]) => [String(((BigInt(p) * 9994n) / 10_000n / x(0.01)) * x(0.01)), q]);
    await w.pass(1);
    const after = w.size();
    assert.ok(after > 5 && after < 10, `${after}`);
    assert.ok(w.cost() <= w.budget / 2n + x(0.1));
    w.nado.levels = real;
    await w.pass(12);
    assert.equal(w.size(), 0, JSON.stringify(state(w, t)));
  });
  it("closing by hand closes a part too, and says why when nothing is left", async () => {
    const w = await world(40);
    w.nado.shape = THIN;
    const sizes = [w.size()];
    let last: string[] = [];
    for (let i = 0; i < 12 && !last.length; i++) {
      last = why(await close(w));
      await w.pass(4);
      sizes.push(w.size());
    }
    assert.ok(sizes[1]! < 10 && sizes[2]! < sizes[1]!, sizes.join());
    assert.ok(last.includes("COST_BUDGET_24H"));
    assert.ok(w.cost() <= w.budget);
  });
  it("the order says what it was asked for, so that a page can tell what is still open", async () => {
    const { orderView } = await import("../src/views.ts"),
      shown = (o: unknown) => orderView(o as never, null, "0x");
    {
      const w = await world(40);
      w.nado.shape = THIN;
      const g = await w.r.signed("CloseIntent", { productId: 2, amountX18: 0n, slippageBps: 30 }),
        a = await w.r.service.submitClose(g.message, g.signature);
      assert.ok(a.accepted);
      assert.ok(a.order.amountX18 < x(10));
      assert.equal(shown(a.order).askedX18, x(10));
      const again = await w.r.service.submitClose(g.message, g.signature);
      assert.ok(again.accepted);
      assert.deepEqual(
        [shown(again.order).askedX18, again.order.amountX18],
        [x(10), a.order.amountX18],
        "asked again after a lost answer",
      );
      await w.pass(2);
      assert.equal(shown(w.r.db.order(a.order.digest)).askedX18, x(10));
    }
    {
      const w = await world(40);
      w.nado.shape = THIN;
      const a = await close(w, 30, x(8));
      assert.ok(a.accepted);
      assert.ok(a.order.amountX18 < x(8));
      assert.equal(a.order.askedX18, x(8), "a part: what was asked for, not the position");
    }
    {
      const w = await world(40);
      w.nado.shape = THIN;
      const g = await w.r.signed("CloseAllIntent", { slippageBps: 30, cancelOrders: false }),
        q = await w.r.service.submitCloseAll(g.message, g.signature);
      assert.ok(q[0]!.order!.amountX18 < x(10));
      assert.equal(q[0]!.order!.askedX18, x(10));
    }
    {
      const w = await world(40),
        a = await close(w);
      assert.ok(a.accepted);
      assert.deepEqual(
        [a.order.amountX18, a.order.askedX18],
        [x(10), x(10)],
        "all of it, at a better price than was signed",
      );
      assert.equal(w.size(), 0);
    }
    {
      const w = await world(3),
        a = await close(w);
      assert.ok(a.accepted);
      assert.equal(a.order.askedX18, null, "as it was signed");
      assert.equal(shown(a.order).askedX18, null);
    }
    {
      const w = await world(3),
        a = await w.r.submit({ isBuy: true, amountX18: x(1), priceX18: x(1000.05) });
      assert.ok(a.accepted);
      assert.equal(a.order.askedX18, null, "never on an order that opens");
    }
  });
  it("a day later there is a new budget", async () => {
    const w = await world(20);
    w.r.db.run("UPDATE fills SET cost=?", String(w.budget));
    assert.ok(why(await close(w)).includes("COST_BUDGET_24H"));
    assert.equal(w.size(), 10);
    await w.pass(8, 3 * 3_600_000);
    await w.pass(2, 1_900_000);
    assert.deepEqual(why(await close(w)), []);
    assert.equal(w.size(), 0);
  });
  it("a take profit with a limit never goes below it", async () => {
    const w = await world(20),
      t = await cond(w, { triggerAbove: true, triggerPriceX18: x(1002), limitPriceX18: x(1002) });
    await w.pass();
    w.nado.shape = THIN;
    w.nado.oracle = x(1002.5);
    await w.pass(3);
    const y = w.nado.executes.filter((e) => e.kind === "place_order");
    assert.ok(y.length);
    for (const e of y)
      assert.ok(BigInt((e.body as { order: { priceX18: string } }).order.priceX18) >= x(1002));
    assert.ok(w.size() < 10 && w.size() > 0);
    assert.equal(state(w, t)[0], "working");
  });
});

describe("every fill at the worst price that was allowed", () => {
  it("costs no more than the budget, however the position is closed and however often", async () => {
    for (const lev of [3, 8, 40])
      for (const slippage of [30, 10, 2]) {
        const w = await world(lev);
        w.nado.realBook = false;
        w.nado.fillAtLimit = true;
        let trigger = 0;
        for (let i = 0; i < 25 && w.size() > 0; i++) {
          if (i % 3 === 2 && !trigger++) {
            await cond(w, { triggerPriceX18: x(999.99), slippageBps: slippage }).catch(() => undefined);
            w.nado.oracle = x(999.9);
          }
          await close(w, slippage, i % 2 ? x(3) : 0n).catch(() => undefined);
          await w.pass(2);
        }
        assert.ok(w.cost() <= w.budget, `${lev}x ${slippage}: ${w.cost()} of ${w.budget}`);
      }
  });
  it("and nothing beyond it is set aside while orders are on their way", async () => {
    const w = await world(8);
    w.nado.shape = THIN;
    w.nado.archiveLagMs = 60_000;
    for (let i = 0; i < 6; i++) {
      await close(w).catch(() => undefined);
      room(w.r);
      w.r.advance(1000);
      const all = w.r.db
        .liveOrders(VAULT)
        .reduce((t, o) => t + mul(abs((o.refX18 ?? 0n) - o.priceX18), o.amountX18), 0n);
      assert.ok(all + w.cost() <= w.budget, `${all} ${w.cost()} ${w.budget}`);
    }
  });
});

describe("while people wait to leave", () => {
  const money = (w: World): bigint => w.r.chain.snap.nav * 10n ** 12n;
  /**
   * This share of the vault asks to leave: in the round that is still open, or in one that is locked and
   * about to be paid.
   */
  const ask = async (w: World, percent: number, locked = false): Promise<void> => {
    w.r.requestRedeem((money(w) * BigInt(percent)) / 100n, locked ? 1 : 2);
    await w.pass(1);
  };
  it("only an order that cannot open anything counts the money of those who have no price yet", () => {
    const vault = { requestedX18: x(1212.5), owedX18: 0n },
      c = long(1250, { vault }),
      a = affordable(sell(), c, L)!;
    assert.equal(a.amountX18, x(10));
    assert.equal(a.priceX18, x(998.13), "as if nobody had asked");
    assert.deepEqual(codes(a, c), []);
    assert.equal(
      affordable(sell({ reduceOnly: false, amountX18: x(20) }), c, L),
      null,
      "turning round: 1% of the 37.50 that stay pays for nothing",
    );
    assert.ok(
      codes(sell({ reduceOnly: false, amountX18: x(20), priceX18: x(999.9) }), c).includes("COST_BUDGET_24H"),
    );
    assert.equal(
      affordable(
        sell({ reduceOnly: false, amountX18: x(20) }),
        long(1250, { vault: { requestedX18: x(625), owedX18: 0n } }),
        L,
      )!.priceX18,
      x(999.69),
      "1% of the 625 that stay",
    );
    assert.ok(
      codes(
        order({ amountX18: x(0.1), priceX18: x(1006) }),
        long(1250, { vault: { requestedX18: x(1250), owedX18: 0n } }),
      ).includes("COST_BUDGET_24H"),
    );
    const owed = long(1250, { vault: { requestedX18: x(1212.5), owedX18: x(625) } });
    assert.equal(affordable(sell(), owed, L)!.priceX18, x(999.07), "1.5% of the 625 that are not owed");
    assert.equal(
      affordable(sell(), long(1250, { vault: { requestedX18: x(1250), owedX18: x(1250) } }), L),
      null,
      "all of it is owed: the keeper closes",
    );
    const spent = (n: number, v: { requestedX18: bigint; owedX18: bigint }) =>
      long(1250, { vault: v, history: { costUsed24hX18: x(n), costUsed7dX18: x(n), costUsed30dX18: x(n) } });
    assert.ok(affordable(sell(), spent(10, vault), L));
    assert.equal(
      affordable(sell(), spent(10, { requestedX18: x(1212.5), owedX18: x(1212.5) }), L),
      null,
      "locked: what was spent before counts against what stays",
    );
  });
  for (const percent of [97, 100])
    for (const lev of [3, 10])
      it(`${percent}% asked, ${lev}x: a stop loss and Close still close everything`, async () => {
        {
          const w = await world(lev),
            t = await cond(w);
          await ask(w, percent);
          assert.equal(w.size(), 10);
          assert.equal(w.r.service.cache.get(VAULT)!.owedX18, 0n);
          w.nado.oracle = x(997.5);
          await w.pass(4);
          assert.equal(w.size(), 0, String(state(w, t)));
          await w.pass(3);
          assert.deepEqual(state(w, t), ["done", null]);
          assert.ok(w.cost() <= w.budget);
        }
        {
          const w = await world(lev);
          await ask(w, percent);
          assert.deepEqual(why(await close(w)), []);
          assert.equal(w.size(), 0);
          assert.ok(
            !(await w.r.submit({ amountX18: x(1), priceX18: x(1000.05) })).accepted,
            "nothing new is opened",
          );
        }
      });
  for (const percent of [30, 70])
    for (const lev of [3, 10])
      it(`${percent}% is owed, ${lev}x: what the keeper has not closed for them, the stop loss and Close do`, async () => {
        {
          const w = await world(lev),
            t = await cond(w);
          w.r.chain.snap.cutoffSec = sec(w.r) - 1;
          await ask(w, percent, true);
          assert.ok(w.r.service.cache.get(VAULT)!.owedX18 > 0n);
          w.nado.oracle = x(997.5);
          await w.pass(8);
          assert.equal(w.size(), 0, String(state(w, t)));
        }
        {
          const w = await world(lev);
          w.r.chain.snap.cutoffSec = sec(w.r) - 1;
          await ask(w, percent, true);
          if (w.size()) assert.deepEqual(why(await close(w)), []);
          assert.equal(w.size(), 0);
        }
      });
  /**
   * Closes and opens again as often as the relay lets it, every fill at the worst price; with `asks`, this
   * share of the vault is asked back at the start and paid on the way. What it cost the others, and the
   * vault, in bps.
   */
  const churn = async (percent: number, lev: number, asks: boolean) => {
    const w = await world(lev);
    w.nado.realBook = false;
    w.nado.fillAtLimit = true;
    const start = w.nado.equity(),
      own = (start * BigInt(percent)) / 100n;
    const give = async (rounds: number): Promise<void> => {
      for (let i = 0; i < rounds; i++) {
        await close(w, 30, i % 2 ? x(3) : 0n).catch(() => undefined);
        await w.pass(2);
        await w.r.submit({ priceX18: x(1003), amountX18: x(3) }).catch(() => undefined);
        await w.pass(2);
      }
    };
    if (asks) await ask(w, percent);
    await give(8);
    const first = w.cost(),
      others = start - own;
    let lost = (first * others) / start;
    if (asks) {
      // settled at the price after the loss, and paid
      const paid = own - (first * own) / start;
      w.nado.quote -= paid;
      const s = w.r.chain.snap;
      s.pendingRedeemShares = 0n;
      s.nav -= paid / 10n ** 12n;
      s.currentEpoch = 3;
      await w.pass(1);
      assert.ok(w.r.service.cache.get(VAULT)!.requestedX18 === 0n);
      const before = w.cost();
      await give(4);
      lost += w.cost() - before;
    }
    return {
      others: Number((lost * 1_000_000n) / others) / 100,
      vault: Number((first * 1_000_000n) / start) / 100,
    };
  };
  for (const [percent, lev] of [
    [50, 3],
    [97, 3],
    [90, 10],
  ] as const)
    it(`${percent}% of the vault asked back at ${lev}x: bad fills cost the others no more than without the request`, async () => {
      const without = await churn(percent, lev, false),
        asked = await churn(percent, lev, true);
      assert.ok(without.others <= 150 && asked.others <= 150, `${without.others} ${asked.others} bps`);
      assert.ok(
        asked.others <= without.others + 2,
        `${asked.others} bps with the request, ${without.others} without`,
      );
    });
});

describe("money that comes and goes during the day", () => {
  const E = (w: World): bigint => w.nado.equity(),
    usd = (x18: bigint): number => Number(x18) / 1e18;
  /** So much comes in (or goes out) through a round: Nado's account and the contract's figure. */
  const move = async (w: World, x18: bigint): Promise<void> => {
    w.nado.quote += x18;
    w.r.chain.snap.nav += x18 / 10n ** 12n;
    await w.pass(1);
  };
  const used = (w: World): bigint =>
    w.r.service.history(w.r.service.vault(VAULT), w.r.chain.snap, E(w)).costUsed24hX18;
  /** Closes and opens again, every fill at the worst price the relay lets through. */
  const give = async (w: World, rounds: number): Promise<void> => {
    for (let i = 0; i < rounds; i++) {
      await close(w, 30, i % 2 ? x(3) : 0n).catch(() => undefined);
      await w.pass(2);
      await w.r.submit({ priceX18: x(1003), amountX18: x(3) }).catch(() => undefined);
      await w.pass(2);
    }
  };
  for (const [lev, steps] of [
    [3, [4]],
    [3, [1.5, 1.5, 1.5, 1.5]],
    [10, [4]],
  ] as const)
    it(`deposits do not refill a used budget: ${lev}x, the vault grows ${steps.map((s) => "x" + s).join(", ")}`, async () => {
      const w = await world(lev);
      w.nado.realBook = false;
      w.nado.fillAtLimit = true;
      let theirs = 1,
        lost = 0,
        seen = 0n;
      const start = E(w),
        count = (): void => {
          lost += usd(w.cost() - seen) * theirs;
          seen = w.cost();
        };
      await give(w, 8);
      count();
      assert.ok(lost > usd(start) * 0.008, "the budget was used");
      for (const k of steps) {
        await move(w, (E(w) * BigInt(k * 10 - 10)) / 10n);
        theirs /= k;
        await give(w, 4);
        count();
      }
      assert.ok(lost <= usd(start) * 0.015, `the others lost ${((lost / usd(start)) * 1e4).toFixed(0)} bps`);
    });
  it("in a vault that grows from 20 to 20,000 USDT0 in a day an honest trader goes on, and always gets out", async () => {
    const w = await world(3);
    w.nado.position = 0n;
    w.nado.vQuote = 0n;
    w.r.db.run("UPDATE positions SET amount='0'");
    w.nado.quote = x(20);
    w.r.chain.snap.nav = 20_000_000n;
    await w.pass(12);
    w.nado.oracle = x(1000);
    assert.deepEqual(why(await w.r.submit({ amountX18: x(0.1), priceX18: x(1000.2) })), []);
    await w.pass(2);
    assert.deepEqual(why(await close(w)), []);
    await w.pass(2);
    const share = Number((used(w) * 1_000_000n) / E(w)) / 100;
    assert.ok(share > 0 && share < 10, `${share} bps`);
    await move(w, x(19_980));
    assert.ok(
      Math.abs(Number((used(w) * 1_000_000n) / E(w)) / 100 - share) < 0.1,
      "the same share as before",
    );
    assert.deepEqual(why(await w.r.submit({ amountX18: x(50), priceX18: x(1000.5) })), []);
    await w.pass(2);
    assert.ok(used(w) < applyBps(E(w), 10));
    assert.deepEqual(why(await close(w)), []);
    assert.equal(w.size(), 0);
    // The first trade after the money has arrived is made with all of it, though the last record is from
    // before.
    const last = w.r.db
      .fillsSince(VAULT, 0)
      .filter((q) => q.costX18 > 0n)
      .at(-1)!;
    assert.ok(last.madeWithX18! > x(19_000), String(last.madeWithX18));
  });
  it("money that goes out takes nothing off, and what comes back changes nothing", async () => {
    const w = await world(3);
    w.nado.shape = [[10, 100]];
    assert.deepEqual(why(await close(w)), []);
    await w.pass(2);
    w.nado.shape = LIQUID;
    const spent = used(w),
      all = E(w);
    assert.ok(spent > x(9.9) && spent <= x(10.2), String(spent));
    await move(w, -all / 2n);
    assert.equal(used(w), spent, "dollars, a larger share of what is left");
    assert.deepEqual(why(await w.r.submit({ amountX18: x(5), priceX18: x(1000.2) })), []);
    await w.pass(2);
    const second = used(w) - spent;
    assert.ok(second > x(0.04), String(second));
    await move(w, all / 2n);
    const now = used(w);
    assert.ok(
      now > spent + second && now >= spent + (second * 19n) / 10n && now <= spent + (second * 21n) / 10n,
      `${now}: only what was spent in the smaller vault counts double`,
    );
  });
  it("the screen shows what the engine judges by", async () => {
    const w = await world(3);
    w.nado.shape = [[10, 100]];
    await close(w);
    await w.pass(2);
    await move(w, E(w));
    const ctx = await w.r.service.context(w.r.service.vault(VAULT), [2]),
      b = w.r.service.budgets(VAULT, ctx);
    assert.ok(ctx.history.costUsed24hX18 > x(19.5));
    assert.equal(b.executionCost24h.usedX18, ctx.history.costUsed24hX18);
    assert.equal(b.executionCost7d.usedX18, ctx.history.costUsed7dX18);
    assert.equal(b.executionCost30d.usedX18, ctx.history.costUsed30dX18);
  });
  it("a database from before: the record of the minute before counts, and where there is none, or nonsense, the dollars", async () => {
    const w = await world(3);
    w.nado.shape = [[10, 100]];
    await close(w);
    await w.pass(2);
    w.nado.shape = LIQUID;
    const spent = used(w);
    w.r.db.run("UPDATE fills SET equity=NULL");
    w.r.db.run("UPDATE orders SET equity=NULL");
    await move(w, E(w));
    assert.ok(used(w) > (spent * 19n) / 10n, "from the records");
    for (const q of ["0", "1", "-5000000000000000000"]) {
      w.r.db.run("UPDATE fills SET equity=?", q);
      assert.equal(used(w), spent, q);
    }
    w.r.db.run("UPDATE fills SET equity=NULL");
    w.r.db.run("DELETE FROM equity");
    (w.r.service as unknown as { past: Map<string, bigint> }).past.clear();
    assert.equal(used(w), spent, "no record at all");
    assert.deepEqual(why(await w.r.submit({ amountX18: x(1), priceX18: x(1000.2) })), []);
  });
});
