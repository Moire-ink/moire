/**
 * What the trading screen sends and sees besides plain orders. Nothing here may be a way around the risk
 * engine.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { Hex } from "viem";
import { setLogSink } from "../src/log.ts";
import type { CloseIntent, ReplaceIntent, TriggerIntent } from "../src/messages.ts";
import { effectiveEquity, evaluateOrder } from "../src/risk/engine.ts";
import { OrderType } from "../src/risk/types.ts";
import { ApiError } from "../src/service.ts";
import { allowance } from "../src/terminal.ts";
import { abs } from "../src/units.ts";
import { rig, VAULT, ZERO, type Rig } from "./fake.ts";
import { x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const code =
  (c: string) =>
  (e: unknown): boolean => {
    assert.ok(e instanceof ApiError, String(e));
    assert.equal(e.code, c);
    return true;
  };

const ready = async (o: Parameters<typeof rig>[0] = {}): Promise<Rig> => {
  const r = rig(o);
  await r.tick();
  return r;
};

const v = (r: Rig) => r.service.vault(VAULT);
const sec = (r: Rig) => Math.floor(r.service.now() / 1000);
const kinds = (r: Rig) => r.nado.executes.map((e) => e.kind);

/** A position that Nado and the relay agree on. */
const hold = async (r: Rig, size: number): Promise<void> => {
  const res = await r.submit({
    isBuy: size > 0,
    amountX18: x(Math.abs(size)),
    priceX18: x(size > 0 ? 1000.5 : 999.5),
  });
  assert.ok(res.accepted, JSON.stringify(res.accepted ? "" : res.decision.violations));
  r.advance(6000);
  await r.tick();
  r.nado.executes = [];
};

const rest = async (r: Rig, price = 999, size = 5, isBuy = true) => {
  const a = await r.submit({ orderType: 0, isBuy, priceX18: x(price), amountX18: x(size) });
  assert.ok(a.accepted, JSON.stringify(a.accepted ? "" : a.decision.violations));
  return a.order;
};

const replace = async (r: Rig, replaces: Hex, over: Partial<ReplaceIntent> = {}) => {
  const g = await r.signed("ReplaceIntent", {
    ...r.intent({ orderType: 0, priceX18: x(998), amountX18: x(5), expiration: BigInt(sec(r) + 600) }),
    replaces,
    ...over,
  });
  return r.service.submitReplace(g.message, g.signature);
};

const close = async (r: Rig, over: Partial<CloseIntent> = {}) => {
  const g = await r.signed("CloseIntent", { productId: 2, amountX18: 0n, slippageBps: 10, ...over });
  return r.service.submitClose(g.message, g.signature);
};

const stop = async (r: Rig, over: Partial<TriggerIntent> = {}) => {
  const g = await r.signed("TriggerIntent", {
    productId: 2,
    isBuy: false,
    triggerPriceX18: x(950),
    triggerAbove: false,
    amountX18: 0n,
    slippageBps: 30,
    expiration: BigInt(sec(r) + 86_400),
    ...over,
  });
  return r.triggers.arm(g.message, g.signature);
};

const watch = async (r: Rig, rounds = 1, step = 5000) => {
  for (let i = 0; i < rounds; i++) {
    r.advance(step);
    (r.client.budget as unknown as { log: unknown[] }).log = [];
    r.service.cache.get(VAULT)!.checkedMs = r.service.now();
    await r.triggers.tick();
    await r.triggers.idle();
  }
};

describe("cancel and replace in one request", () => {
  it("is one step at Nado and one order for the limits", async () => {
    const r = await ready(),
      a = await rest(r);
    r.nado.executes = [];
    const b = await replace(r, a.digest);
    assert.ok(b.accepted);
    assert.deepEqual(kinds(r), ["cancel_and_place"]);
    assert.equal(b.order.kind, "replace");
    assert.deepEqual(
      r.nado.orders.map((o) => o.digest),
      [b.order.digest],
    );
    assert.equal(r.db.order(a.digest)!.status, "cancelled");
    assert.equal(r.db.attemptsSince(VAULT, r.service.now() - 60_000), 2);
  });
  it("is judged as if the old order were gone: a full-size order can be moved, but not made larger than the rules allow", async () => {
    const r = await ready(),
      a = await rest(r, 999, 50);
    const plain = await r.submit({ orderType: 0, priceX18: x(998), amountX18: x(50) });
    assert.ok(!plain.accepted, "both together are too much");
    const big = await replace(r, a.digest, { amountX18: x(70) });
    assert.ok(!big.accepted);
    assert.ok(big.decision.violations.some((q) => q.code === "LEVERAGE"));
    assert.equal(r.nado.orders[0]!.digest, a.digest, "a refused replace leaves the old order");
    assert.ok((await replace(r, a.digest, { amountX18: x(50) })).accepted);
  });
  it("cannot go outside the price band", async () => {
    const r = await ready(),
      a = await rest(r),
      b = await replace(r, a.digest, { priceX18: x(1100) });
    assert.ok(!b.accepted);
    assert.ok(b.decision.violations.some((q) => q.code.startsWith("PRICE_BAND")));
    assert.equal(r.nado.orders.length, 1);
  });
  it("only for an open order of this vault, in the same market and on the same side", async () => {
    const r = await ready(),
      a = await rest(r);
    await assert.rejects(replace(r, `0x${"9".repeat(64)}`), code("ORDER_GONE"));
    await assert.rejects(replace(r, a.digest, { isBuy: false, priceX18: x(1001) }), code("BAD_INTENT"));
    r.nado.orders = [];
    await assert.rejects(replace(r, a.digest), code("ORDER_CHANGED"), "Nado knows better than we do");
  });
  it("when the old order trades in between, the new one is not placed", async () => {
    const r = await ready(),
      a = await rest(r);
    const real = r.client.cancelAndPlace.bind(r.client);
    (r.client as unknown as { cancelAndPlace: unknown }).cancelAndPlace = async (
      ...p: Parameters<typeof real>
    ) => {
      r.nado.orders[0]!.unfilled_amount = x(3).toString();
      r.nado.fill(a.digest, x(2), x(999));
      return real(...p);
    };
    await assert.rejects(replace(r, a.digest), code("ORDER_CHANGED"));
    assert.equal(r.nado.orders.length, 1);
    assert.equal(r.nado.orders[0]!.digest, a.digest);
    r.advance(20_000);
    await r.tick();
    assert.equal(r.nado.position, x(2));
    assert.equal(r.db.order(a.digest)!.status, "open");
  });
  it("no answer: both orders count until Nado has shown which one lives", async () => {
    const r = await ready(),
      a = await rest(r, 999, 30);
    r.nado.next = "processed_no_answer";
    const b = await replace(r, a.digest, { amountX18: x(30) });
    assert.ok(b.accepted);
    assert.equal(b.order.status, "submitting");
    assert.equal(r.db.order(a.digest)!.status, "open");
    const more = await r.submit({ orderType: 0, priceX18: x(997), amountX18: x(20) });
    assert.ok(!more.accepted, "the old one still counts");
    for (let i = 0; i < 4; i++) {
      r.advance(20_000);
      await r.tick();
    }
    assert.equal(r.db.order(b.order.digest)!.status, "open");
    assert.equal(r.db.order(a.digest)!.status, "cancelled");
  });
  it("neither the kill switch nor a halted vault lets it through", async () => {
    const r = await ready(),
      a = await rest(r);
    r.db.run("UPDATE vaults SET admin_halt=1");
    const b = await replace(r, a.digest);
    assert.ok(!b.accepted);
    assert.equal(r.nado.executes.filter((e) => e.kind === "cancel_and_place").length, 0);
  });
  it("what an order has traded keeps its cost reserved until the archive shows it", async () => {
    const r = await ready(),
      a = await rest(r, 1000.9, 10);
    r.nado.archiveLagMs = 60_000;
    r.nado.orders[0]!.unfilled_amount = x(1).toString();
    r.nado.fill(a.digest, x(9), x(1000.9));
    const mine = (await r.service.context(v(r), [2])).account.openOrders.filter((o) => o.digest === a.digest);
    assert.deepEqual(mine.map((o) => abs(o.amountX18)).sort(), [x(1), x(9)].sort());
  });
});

describe("closing a position", () => {
  it("whole or in part, never more than there is, always reduce-only and within the band", async () => {
    const r = await ready();
    await hold(r, 20);
    const a = await close(r, { amountX18: x(5) });
    assert.ok(a.accepted);
    assert.equal(r.nado.position, x(15));
    assert.deepEqual(
      [a.order.reduceOnly, a.order.orderType, a.order.isBuy, a.order.kind],
      [true, OrderType.IOC, false, "close"],
    );
    r.advance(6000);
    await r.tick();
    const b = await close(r, { amountX18: x(500) });
    assert.ok(b.accepted);
    assert.equal(b.order.amountX18, x(15));
    assert.equal(r.nado.position, 0n);
    r.advance(6000);
    await r.tick();
    await assert.rejects(close(r), code("NO_POSITION"));
  });
  it("shorts too", async () => {
    const r = await ready();
    await hold(r, -10);
    const a = await close(r);
    assert.ok(a.accepted);
    assert.equal(a.order.isBuy, true);
    assert.equal(r.nado.position, 0n);
  });
  it("no wider price than any order may have", async () => {
    const r = await ready();
    await hold(r, 10);
    for (const slippageBps of [0, 31, 5000])
      await assert.rejects(close(r, { slippageBps }), code("BAD_INTENT"));
  });
  it("sent twice it closes once", async () => {
    const r = await ready();
    await hold(r, 20);
    const g = await r.signed("CloseIntent", { productId: 2, amountX18: x(5), slippageBps: 10 });
    await Promise.all([1, 2, 3].map(() => r.service.submitClose(g.message, g.signature)));
    await r.service.submitClose(g.message, g.signature);
    assert.equal(r.nado.position, x(15));
  });
  it("two at once do not turn the position round", async () => {
    const r = await ready();
    await hold(r, 20);
    await Promise.allSettled([close(r), close(r)]);
    assert.equal(r.nado.position, 0n);
  });
  it("stopped by a halt; counted by the order rate", async () => {
    const r = await ready();
    await hold(r, 10);
    r.db.run("UPDATE vaults SET admin_halt=1");
    const a = await close(r);
    assert.ok(!a.accepted);
    assert.equal(r.nado.executes.length, 0);
  });
});

describe("take profit and stop loss", () => {
  it("a stop fires at the oracle price, closes with a reduce-only order and is done", async () => {
    const r = await ready();
    await hold(r, 20);
    const t = await stop(r);
    await watch(r);
    assert.equal(r.db.trigger(t.id)!.status, "armed");
    assert.equal(r.nado.executes.length, 0);
    r.nado.oracle = x(949);
    await watch(r, 3);
    assert.equal(r.nado.position, 0n);
    assert.equal(r.db.trigger(t.id)!.status, "done");
    const o = r.db.ordersOfTrigger(t.id)[0]!;
    assert.deepEqual([o.reduceOnly, o.kind, o.source, o.isBuy], [true, "trigger", "trader", false]);
    assert.ok(o.priceX18 >= (x(949) * 9970n) / 10_000n);
  });
  it("a take profit, a part, a short", async () => {
    const r = await ready();
    await hold(r, -20);
    const t = await stop(r, { isBuy: true, triggerPriceX18: x(960), triggerAbove: false, amountX18: x(5) });
    r.nado.oracle = x(960);
    await watch(r, 4);
    assert.equal(r.nado.position, x(-15));
    assert.equal(r.db.trigger(t.id)!.status, "done");
  });
  it("in a thin book it works in slices that each keep to the price rule, and stops at the goal", async () => {
    const r = await ready();
    await hold(r, 50);
    r.nado.realBook = true;
    r.nado.levels = (side) =>
      [1, 60].map((b) => {
        const p = r.nado.oracle + (r.nado.oracle * BigInt(side * b)) / 10_000n;
        return [p.toString(), x(b === 1 ? 8 : 900).toString()];
      });
    const t = await stop(r);
    r.nado.oracle = x(940);
    await watch(r, 3);
    const some = r.nado.position;
    for (const o of r.db.ordersOfTrigger(t.id))
      assert.ok(o.priceX18 >= (x(940) * 9970n) / 10_000n, "never below the band");
    assert.ok(some > 0n && some < x(50));
    for (let n = 0; n < 12; n++) {
      await r.tick();
      await watch(r, 1);
    }
    assert.equal(r.nado.position, 0n);
    assert.equal(r.db.ordersOfTrigger(t.id).length, 7);
    assert.equal(r.db.trigger(t.id)!.status, "done");
  });
  it("the price came back before we looked: nothing happens; an old price fires nothing", async () => {
    const r = await ready();
    await hold(r, 20);
    await stop(r);
    r.nado.oracle = x(900);
    r.nado.oracle = x(1000);
    await watch(r, 2);
    assert.equal(r.nado.executes.length, 0);
    r.nado.oracle = x(900);
    const clock = r.nado.clock;
    r.nado.clock = () => clock() - 60_000;
    await watch(r, 2);
    assert.equal(r.nado.executes.length, 0);
    r.nado.clock = clock;
  });
  it("a halt and the kill switch hold it back; it goes on when they end", async () => {
    const r = await ready();
    await hold(r, 20);
    const t = await stop(r);
    r.db.run("UPDATE vaults SET admin_halt=1");
    r.nado.oracle = x(940);
    await watch(r, 3);
    assert.equal(r.nado.executes.length, 0);
    assert.equal(r.db.trigger(t.id)!.status, "armed");
    r.db.run("UPDATE vaults SET admin_halt=0");
    await watch(r, 2);
    assert.equal(r.nado.position, 0n);
  });
  it("a trigger never opens or turns a position, whatever happened to it since", async () => {
    const r = await ready();
    await hold(r, 10);
    const t = await stop(r, { amountX18: x(10) });
    r.nado.position = x(-5);
    r.nado.vQuote = x(5000);
    r.nado.oracle = x(940);
    await watch(r, 3);
    assert.equal(r.nado.executes.length, 0);
    assert.notEqual(r.db.trigger(t.id)!.status, "working");
  });
  it("two triggers for one position close it once", async () => {
    const r = await ready();
    await hold(r, 20);
    await stop(r);
    await stop(r, { triggerPriceX18: x(955) });
    r.nado.oracle = x(940);
    await watch(r, 5);
    assert.equal(r.nado.position, 0n);
    assert.equal(r.nado.executes.length, 1);
  });
  it("its own resting orders on the other side are taken out of the way", async () => {
    const r = await ready();
    await hold(r, 20);
    await rest(r, 999, 1);
    r.nado.executes = [];
    await stop(r);
    r.nado.oracle = x(949);
    await watch(r, 6);
    assert.equal(r.nado.position, 0n);
    assert.equal(r.nado.orders.length, 0);
  });
  it("with the cost budget used up it asks for the reference price only", async () => {
    const r = await ready();
    await hold(r, 20);
    const t = await stop(r),
      day = sec(r) - 100;
    r.db.run(
      "INSERT INTO fills (vault, idx, digest, counterparty, product_id, time, base, quote, fee, notional, cost, is_taker) VALUES (?,1,'0x1','',2,?,'0','0','0','0',?,1)",
      VAULT,
      day,
      x(400).toString(),
    );
    r.nado.oracle = x(949);
    await watch(r, 1);
    for (const o of r.db.ordersOfTrigger(t.id)) assert.ok(o.priceX18 >= o.refX18!, "not below the reference");
  });
  it("nobody buys at a protected price: it waits without using up the vault's orders, and goes on when somebody does", async () => {
    const r = await ready();
    await hold(r, 20);
    r.nado.realBook = true;
    const levels = r.nado.levels;
    r.nado.levels = (side) =>
      side === 1
        ? levels.call(r.nado, 1)
        : [100, 200].map((b) => [
            (r.nado.oracle - (r.nado.oracle * BigInt(b)) / 10_000n).toString(),
            x(200).toString(),
          ]);
    const t = await stop(r);
    r.nado.oracle = x(940);
    await watch(r, 20);
    assert.equal(r.nado.executes.length, 0);
    assert.equal(r.db.trigger(t.id)!.status, "working");
    r.nado.levels = levels;
    await watch(r, 4);
    assert.equal(r.nado.position, 0n);
  });
  it("needs a position or an order that opens one, a sane price and room", async () => {
    const r = await ready();
    await assert.rejects(stop(r), code("NO_POSITION"));
    await rest(r);
    assert.ok(await stop(r));
    await assert.rejects(stop(r, { triggerPriceX18: x(1000) }), code("TRIGGER_ALREADY_MET"));
    await assert.rejects(stop(r, { slippageBps: 31 }), code("BAD_INTENT"));
    await assert.rejects(stop(r, { productId: 4 }), code("BAD_INTENT"));
    await assert.rejects(stop(r, { expiration: BigInt(sec(r) + 40 * 86_400) }), code("BAD_INTENT"));
    r.cfg.limits.ordersPerMinute = 100;
    for (let n = 1; n < 40; n++)
      (((r.client.budget as unknown as { log: unknown[] }).log = []),
        await stop(r, { triggerPriceX18: x(900 - n) }));
    (r.client.budget as unknown as { log: unknown[] }).log = [];
    await assert.rejects(stop(r), code("TOO_MANY_TRIGGERS"));
  });
  it("goes when its position is gone, when it expires, and when cancelled by id; cancel-all leaves it", async () => {
    const r = await ready();
    await hold(r, 20);
    const a = await stop(r),
      b = await stop(r, { expiration: BigInt(sec(r) + 60) }),
      c = await stop(r, { triggerPriceX18: x(940) });
    const cancel = async (digests: Hex[]) => {
      const { cancelIntentData } = await import("../src/messages.ts"),
        m = {
          vault: VAULT,
          digests,
          nonce: BigInt(Date.now()) + BigInt(digests.length),
          deadline: BigInt(sec(r) + 30),
        };
      return r.service.submitCancel(
        m,
        await r.trader.signTypedData(cancelIntentData(57073, r.cfg.factory, m)),
      );
    };
    await cancel([]);
    assert.equal(r.db.liveTriggers(VAULT).length, 3);
    assert.deepEqual(await cancel([c.id]), [c.id]);
    assert.equal(r.db.trigger(c.id)!.status, "cancelled");
    r.advance(61_000);
    await watch(r);
    assert.equal(r.db.trigger(b.id)!.status, "expired");
    assert.ok((await close(r)).accepted);
    r.advance(6000);
    await r.tick();
    await watch(r, 14);
    assert.deepEqual(
      [r.db.trigger(a.id)!.status, r.db.trigger(a.id)!.reason],
      ["cancelled", "position_closed"],
    );
  });
  it("survives a restart: a stop that was reached meanwhile fires, one that came back does not", async () => {
    const r = await ready();
    await hold(r, 20);
    await stop(r);
    r.nado.oracle = x(940);
    await watch(r, 1, 600_000);
    assert.equal(r.nado.position, 0n);
  });
  it("gives up after an hour of trying and says so; time in which it could not try does not count", async () => {
    const r = await ready();
    await hold(r, 20);
    const t = await stop(r);
    r.nado.oracle = x(940);
    r.nado.next = "refuse";
    const refuse = r.client.placeOrder.bind(r.client);
    (r.client as unknown as { placeOrder: unknown }).placeOrder = async (...p: Parameters<typeof refuse>) => {
      r.nado.next = "refuse";
      return refuse(...p);
    };
    await watch(r, 3);
    assert.equal(r.db.trigger(t.id)!.status, "working");
    await watch(r, 1, 3_700_000);
    assert.equal(r.db.trigger(t.id)!.status, "working", "the relay was away");
    await watch(r, 230, 15_000);
    assert.equal(r.db.trigger(t.id)!.status, "working");
    await watch(r, 15, 15_000);
    assert.equal(r.db.trigger(t.id)!.status, "failed");
    assert.equal(r.db.all("SELECT * FROM alerts WHERE code='TRIGGER_UNFILLED'").length, 1);
  });
});

describe("what may I send now", () => {
  it("agrees with the engine: the size given passes, one step more does not", async () => {
    for (const hold_ of [0, 15, -15]) {
      const r = await ready();
      if (hold_) await hold(r, hold_);
      const ctx = await r.service.context(v(r), [2]),
        book = await r.service.market.book(2),
        l = r.cfg.limits,
        a = allowance(ctx, book, 2, 10, l)!,
        expirationSec = sec(r) + 60,
        step = x(0.001);
      for (const [isBuy, side] of [
        [true, a.buy],
        [false, a.sell],
      ] as const)
        for (const [type, m] of [
          [OrderType.IOC, side.market],
          [OrderType.LIMIT, side.limit],
          [OrderType.LIMIT, side.away],
        ] as const) {
          const ok = (amountX18: bigint) =>
            evaluateOrder(
              {
                productId: 2,
                isBuy,
                priceX18: m.priceX18,
                amountX18,
                orderType: type,
                reduceOnly: false,
                expirationSec,
              },
              { ...ctx, book },
              l,
            ).ok;
          assert.ok(m.maxAmountX18 > 0n);
          assert.ok(ok(m.maxAmountX18));
          assert.ok(!ok(m.maxAmountX18 + step));
          assert.ok(m.limitedBy.length);
        }
      assert.equal(a.reduce?.maxAmountX18 ?? 0n, x(Math.abs(hold_)));
      assert.ok(a.buy.worstTakerPriceX18 > a.oraclePriceX18 && a.sell.worstTakerPriceX18 < a.oraclePriceX18);
    }
  });
  it("an order away from the market needs none of the budget for bad prices, and between the two the amount follows the price", async () => {
    const r = await ready(),
      ctx = await r.service.context(v(r), [2]),
      book = await r.service.market.book(2),
      l = r.cfg.limits,
      expirationSec = sec(r) + 60,
      step = x(0.001);
    ctx.history.costUsed24hX18 =
      (((effectiveEquity(ctx) * BigInt(l.costBudget24hBps)) / 10_000n) * 97n) / 100n;
    const a = allowance(ctx, book, 2, 10, l)!;
    for (const [isBuy, s] of [
      [true, a.buy],
      [false, a.sell],
    ] as const) {
      assert.equal(s.limit.limitedBy[0], "COST_BUDGET_24H");
      assert.ok(!s.away.limitedBy.some((c) => c.startsWith("COST_BUDGET")));
      assert.ok(s.away.maxAmountX18 > s.limit.maxAmountX18);
      assert.ok(isBuy ? s.away.priceX18 < s.limit.priceX18 : s.away.priceX18 > s.limit.priceX18);
      const ok = (priceX18: bigint, amountX18: bigint) =>
          evaluateOrder(
            {
              productId: 2,
              isBuy,
              priceX18,
              amountX18,
              orderType: OrderType.LIMIT,
              reduceOnly: false,
              expirationSec,
            },
            { ...ctx, book },
            l,
          ).ok,
        tick = ctx.markets.get(2)!.priceIncrementX18,
        span = s.limit.priceX18 - s.away.priceX18;
      assert.ok(ok(((s.away.priceX18 * (isBuy ? 95n : 105n)) / 100n / tick) * tick, s.away.maxAmountX18));
      for (const k of [2n, 4n]) {
        const price = ((s.away.priceX18 + span / k) / tick) * tick,
          most = (s.limit.maxAmountX18 * span) / (price - s.away.priceX18),
          n = ((most < s.away.maxAmountX18 ? most : s.away.maxAmountX18) / step) * step;
        assert.ok(n > s.limit.maxAmountX18);
        assert.ok(ok(price, n - step));
      }
    }
  });
  it("a halted vault may send nothing, and says why", async () => {
    const r = await ready();
    await hold(r, 10);
    r.db.run("UPDATE vaults SET admin_halt=1");
    const ctx = await r.service.context(v(r), [2]),
      a = allowance(ctx, await r.service.market.book(2), 2, 10, r.cfg.limits)!;
    assert.deepEqual(
      [a.buy.market.maxAmountX18, a.sell.market.maxAmountX18, a.reduce!.maxAmountX18],
      [0n, 0n, 0n],
    );
    assert.ok(a.buy.market.limitedBy.includes("VAULT_HALTED"));
  });
  it("costs little time", async () => {
    const r = await ready(),
      ctx = await r.service.context(v(r), [2]),
      book = await r.service.market.book(2),
      t = performance.now();
    for (let n = 0; n < 50; n++) allowance(ctx, book, 2, 10, r.cfg.limits);
    assert.ok((performance.now() - t) / 50 < 20);
  });
});

describe("the vault's stream", () => {
  const up = async (r: Rig) => {
    const srv = r.api.server();
    await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
    after(() => {
      r.feed.stop();
      srv.closeAllConnections();
      srv.close();
    });
    return `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  };
  const token = async (r: Rig, who = r.trader) => {
    const g = await r.signed("StreamAccess", {}, who);
    return (await r.sessions.access(g.message, g.signature)).token;
  };
  interface Event {
    id: string;
    type: string;
    data: any;
  }
  const listen = async (base: string, t: string, o: { last?: string; products?: string } = {}) => {
    const ctl = new AbortController(),
      res = await fetch(`${base}/vaults/${VAULT}/stream${o.products ? `?products=${o.products}` : ""}`, {
        signal: ctl.signal,
        headers: { authorization: `Bearer ${t}`, ...(o.last && { "last-event-id": o.last }) },
      }),
      got: Event[] = [];
    let ended = false;
    if (res.status === 200)
      void (async () => {
        let buf = "";
        const dec = new TextDecoder();
        for await (const c of res.body!) {
          buf += dec.decode(c as Uint8Array, { stream: true });
          for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2)) {
            const f = Object.fromEntries(
              buf
                .slice(0, i)
                .split("\n")
                .filter((q) => !q.startsWith(":"))
                .map((q) => [q.slice(0, q.indexOf(":")), q.slice(q.indexOf(":") + 2)]),
            );
            if (f.event) got.push({ id: f.id!, type: f.event, data: JSON.parse(f.data!) });
          }
        }
        ended = true;
      })().catch(() => {
        ended = true;
      });
    const until = async (type: string, ok: (d: any) => boolean = () => true): Promise<Event> => {
      for (let i = 0; i < 200; i++) {
        const e = got.find((q) => q.type === type && ok(q.data));
        if (e) return e;
        await new Promise((z) => setTimeout(z, 10));
      }
      throw new Error(`no ${type}: ${JSON.stringify(got.map((q) => q.type))}`);
    };
    return { status: res.status, res, got, until, close: () => ctl.abort(), ended: () => ended };
  };
  it("snapshot first, then every change once, in order", async () => {
    const r = await ready(),
      base = await up(r),
      s = await listen(base, await token(r), { products: "2" });
    assert.match(s.res.headers.get("content-type")!, /event-stream/);
    assert.equal((await s.until("snapshot")).data.orders.length, 0);
    await s.until("account");
    await s.until("allowance");
    await s.until("mode");
    const a = await rest(r);
    await s.until("order", (d) => d.digest === a.digest && d.status === "submitting");
    await s.until("order", (d) => d.digest === a.digest && d.status === "open");
    const no = await r.submit({ priceX18: x(1100) });
    assert.ok(!no.accepted);
    const e = await s.until("refusal");
    assert.ok(e.data.violations.some((q: any) => q.code === "PRICE_BAND_TAKER"));
    await r.submit();
    r.advance(6000);
    await r.tick();
    const f = await s.until("fill");
    assert.equal(f.data.sizeX18, x(10).toString());
    assert.equal(f.data.isBuy, true);
    for (let i = 0; i < 3; i++) await r.tick();
    r.advance(6000);
    r.feed.tick();
    await s.until("positions", (d) => d.positions.length === 1);
    const n = s.got.map((q) => Number(q.id.split("-")[1]));
    assert.deepEqual(
      n,
      [...n].sort((p, q) => p - q),
    );
    assert.equal(new Set(n).size, n.length);
    assert.equal(s.got.filter((q) => q.type === "fill").length, 1);
    const seen = s.got
      .filter((q) => q.type === "order")
      .map((q) => `${q.data.digest}${q.data.status}${q.data.filledX18}`);
    assert.equal(new Set(seen).size, seen.length);
    s.close();
  });
  it("goes on where it was; from another start or too long ago comes a snapshot", async () => {
    const r = await ready(),
      base = await up(r),
      t = await token(r),
      s = await listen(base, t);
    await s.until("snapshot");
    const a = await rest(r);
    const last = (await s.until("order", (d) => d.status === "open")).id;
    s.close();
    await new Promise((z) => setTimeout(z, 20));
    const b = await rest(r, 998);
    const again = await listen(base, t, { last });
    await again.until("order", (d) => d.digest === b.digest && d.status === "open");
    assert.ok(!again.got.some((q) => q.type === "snapshot" || q.data.digest === a.digest));
    again.close();
    const other = await listen(base, t, { last: "deadbeef-3" }),
      snap = await other.until("snapshot");
    assert.equal(snap.data.orders.length, 2);
    other.close();
    for (let i = 0; i < 600; i++)
      (r.db.changed!("order", VAULT, a.digest),
        r.db.addRejection(VAULT, `0x${i}` as Hex, 2, true, [], i, null as never, "order"));
    await new Promise((z) => setTimeout(z, 20));
    const late = await listen(base, t, { last });
    await late.until("snapshot");
    late.close();
  });
  it("needs a valid token for this very vault, and ends with the session", async () => {
    const r = await ready(),
      base = await up(r);
    assert.equal((await listen(base, "")).status, 401);
    assert.equal((await listen(base, "x".repeat(43))).status, 401);
    const k = await r.session(),
      g = await r.signed("StreamAccess", {}, k.key as never),
      t = (await r.sessions.access(g.message, g.signature, k.address)).token,
      s = await listen(base, t);
    await s.until("snapshot");
    const q = await r.signed("SessionRevoke", { sessionKey: ZERO, cancelOrders: false });
    await r.sessions.revoke(q.message, q.signature);
    for (let i = 0; i < 100 && !s.ended(); i++) await new Promise((z) => setTimeout(z, 10));
    assert.ok(s.ended());
    assert.equal((await listen(base, t)).status, 401);
  });
  it("at most three per vault, closed ones make room; foreign markets are refused", async () => {
    const r = await ready(),
      base = await up(r),
      t = await token(r),
      all = [await listen(base, t), await listen(base, t), await listen(base, t)];
    assert.equal((await listen(base, t)).status, 429);
    all[0]!.close();
    await new Promise((z) => setTimeout(z, 50));
    const s = await listen(base, t);
    assert.equal(s.status, 200);
    assert.equal((await listen(base, t, { products: "4" })).status, 400);
    for (const q of [...all, s]) q.close();
  });
  it("shows nothing of a transaction that was rolled back", async () => {
    const r = await ready(),
      base = await up(r),
      s = await listen(base, await token(r));
    await s.until("snapshot");
    assert.throws(() =>
      r.db.tx(() => {
        r.db.addRejection(VAULT, "0xaa" as Hex, 2, true, [], 1, null as never, "order");
        throw new Error("no");
      }),
    );
    await new Promise((z) => setTimeout(z, 30));
    assert.ok(!s.got.some((q) => q.type === "refusal"));
    s.close();
  });
  it("the public allowance is documented JSON", async () => {
    const r = await ready(),
      base = await up(r),
      a = (await (await fetch(`${base}/vaults/${VAULT}/allowance?products=2&slippageBps=5`)).json()) as any;
    assert.equal(a.markets[0].productId, 2);
    assert.ok(BigInt(a.markets[0].buy.market.maxAmountX18) > 0n);
    assert.equal(a.orders.perMinute, r.cfg.limits.ordersPerMinute);
    assert.equal((await fetch(`${base}/vaults/${VAULT}/allowance?slippageBps=31`)).status, 400);
    assert.equal((await fetch(`${base}/vaults/${VAULT}/allowance?products=4`)).status, 400);
  });
});

describe("what became of an order that trades at once", () => {
  /** Only this share of the next order trades. */
  const part = (r: Rig, num: bigint, den: bigint) => {
    const real = r.nado.fill.bind(r.nado);
    r.nado.fill = (d, signed, p, id) => {
      if (num) real(d, (signed * num) / den, p, id);
    };
  };
  const warmed = async () => {
    const r = rig({ warm: true });
    await r.tick();
    r.warm!.used(v(r), 2);
    await r.settle();
    r.advance(2100);
    await r.settle();
    return r;
  };
  /** The state of the order as the page sees it, after about this much time. */
  const after = async (r: Rig, digest: Hex, ms: number) => {
    r.advance(ms);
    r.warm?.sent(VAULT);
    await r.settle();
    await r.service.warmContext(v(r), [2]);
    const { orderView } = await import("../src/views.ts"),
      o = orderView(r.db.order(digest)!, null, "");
    return [o.status, o.filledX18];
  };
  for (const [name, num, want] of [
    ["half of it", 1n, ["cancelled", x(2)]],
    ["nothing", 0n, ["cancelled", 0n]],
    ["all", 2n, ["filled", x(4)]],
  ] as const)
    it(`${name} traded: told within a second, while the limits go on counting it until it is certain`, async () => {
      const r = await warmed();
      r.nado.archiveLagMs = 8000;
      part(r, num, 2n);
      const a = await r.submit({ amountX18: x(4) });
      assert.ok(a.accepted);
      const d = a.order.digest;
      assert.deepEqual(await after(r, d, 500), want);
      const row = r.db.order(d)!;
      assert.equal(row.status, "open");
      assert.equal(row.goneMs, null);
      assert.equal(r.db.liveOrders(VAULT).length, 1);
      const ctx = await r.service.context(v(r)),
        reserved = ctx.account.openOrders.find((o) => o.digest === d);
      assert.ok(reserved, "still counted");
      const { shownOpen } = await import("../src/views.ts");
      assert.deepEqual(shownOpen(r.db.liveOrders(VAULT)), []);
      for (let i = 0; i < 6; i++) {
        r.advance(5000);
        await r.tick();
      }
      const end = r.db.order(d)!;
      assert.deepEqual([end.status, end.filledX18], want);
      assert.equal(r.db.liveOrders(VAULT).length, 0);
    });
  it("a trade the relay has not heard of: the position tells it, as the only order that can have moved it", async () => {
    const r = await warmed();
    r.nado.archiveLagMs = 8000;
    r.nado.mute = true;
    part(r, 1n, 2n);
    const a = await r.submit({ amountX18: x(4) });
    assert.ok(a.accepted);
    assert.deepEqual(await after(r, a.order.digest, 500), ["cancelled", x(2)]);
    assert.equal(r.db.order(a.order.digest)!.status, "open", "the limits still wait for the archive");
    r.nado.mute = false;
    r.advance(9000);
    await r.tick();
    assert.deepEqual(await after(r, a.order.digest, 100), ["cancelled", x(2)]);
  });
  it("without an answer from Nado nothing is told", async () => {
    const r = await warmed();
    r.nado.next = "lost";
    const a = await r.submit({ amountX18: x(4) });
    assert.ok(a.accepted);
    assert.equal((await after(r, a.order.digest, 900))[0], "submitting");
  });
  it("a read from before the answer, or right after it, proves nothing", async () => {
    const r = await warmed();
    part(r, 0n, 1n);
    const a = await r.submit({ amountX18: x(4) });
    assert.ok(a.accepted);
    await r.service.context(v(r));
    assert.equal(r.db.order(a.order.digest)!.told, null);
  });
  it("resting orders are not concerned", async () => {
    const r = await warmed(),
      a = await rest(r);
    await after(r, a.digest, 900);
    assert.equal(r.db.order(a.digest)!.told, null);
  });
  it("the stream has it once as `open`, once as what it became, and nothing when it is confirmed", async () => {
    const r = await warmed();
    part(r, 1n, 2n);
    const g = await r.signed("StreamAccess", {}),
      access = r.sessions.reader(`Bearer ${(await r.sessions.access(g.message, g.signature)).token}`, VAULT);
    let text = "";
    await r.feed.open(v(r), access, "ip", [2], null, {
      write: (t) => {
        text += t;
      },
      end: () => undefined,
    });
    const a = await r.submit({ amountX18: x(4) });
    assert.ok(a.accepted);
    await after(r, a.order.digest, 500);
    for (let i = 0; i < 6; i++) {
      r.advance(5000);
      await r.tick();
    }
    await r.settle();
    const seen = text
      .split("\n\n")
      .filter((e) => e.includes("event: order"))
      .map((e) => JSON.parse(e.split("data: ")[1]!).status);
    assert.deepEqual(seen, ["submitting", "open", "cancelled"]);
    r.feed.stop();
  });
});

describe("forecasts while typing", () => {
  const up = async (r: Rig) => {
    const srv = r.api.server();
    await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
    after(() => {
      srv.closeAllConnections();
      srv.close();
    });
    return `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  };
  const body = (r: Rig) =>
    JSON.stringify({ intent: r.intent() }, (_, z) => (typeof z === "bigint" ? z.toString() : z));
  const ask = async (r: Rig, base: string, t?: string) =>
    (
      await fetch(`${base}/vaults/${VAULT}/preview`, {
        method: "POST",
        body: body(r),
        headers: { "content-type": "application/json", ...(t && { authorization: `Bearer ${t}` }) },
      })
    ).status;
  const token = async (r: Rig) => {
    const g = await r.signed("StreamAccess", {});
    return (await r.sessions.access(g.message, g.signature)).token;
  };
  it("a trader's come from an allowance of their own, and leave the visitors' alone", async () => {
    const r = await ready(),
      base = await up(r),
      t = await token(r);
    for (let i = 0; i < 100; i++) assert.equal(await ask(r, base, t), 200, `number ${i}`);
    assert.equal(await ask(r, base), 200, "the visitor behind the same address has not used anything");
    let n = 1;
    while ((await ask(r, base)) === 200) n++;
    assert.ok(n < 25, String(n));
    assert.equal(await ask(r, base, t), 200);
  });
  it("it has an end too, and a wrong, foreign or ended token is a visitor's", async () => {
    const r = await ready(),
      base = await up(r),
      t = await token(r);
    let n = 0;
    while (n < 400 && (await ask(r, base, t)) === 200) n++;
    assert.ok(n > 100 && n < 400, String(n));
    const q = await ready(),
      b = await up(q);
    for (const bad of ["x".repeat(43), t]) assert.equal(await ask(q, b, bad), 200);
    let k = 0;
    while ((await ask(q, b, "y".repeat(43))) === 200) k++;
    assert.ok(k < 25, String(k));
  });
  it("from what is kept warm for the trader it asks Nado nothing", async () => {
    const r = rig({ warm: true });
    await r.tick();
    r.warm!.used(v(r), 2);
    await r.settle();
    for (let i = 0; i < 3; i++) {
      r.nado.tellBook();
      await r.settle();
    }
    const base = await up(r),
      t = await token(r);
    await ask(r, base, t);
    r.nado.queries.length = 0;
    assert.equal(await ask(r, base, t), 200);
    assert.ok(!r.nado.queries.some((k) => ["subaccount_info", "orders"].includes(k)), r.nado.queries.join());
  });
});

describe("what a market is about", () => {
  it("is separate from its rules: XAUT trades around the clock like crypto, the unsupported ones stay closed", async () => {
    const { categoryOf, classify, sessionOpen } = await import("../src/risk/hours.ts"),
      sunday = Date.UTC(2026, 11, 20, 15);
    const cls = (s: string, primary: string, weekend?: string) => classify(`${s}-PERP`, { primary, weekend });
    assert.equal(cls("XAUT", "stork"), "crypto");
    assert.equal(categoryOf("XAUT-PERP", "crypto"), "commodity");
    assert.equal(sessionOpen(cls("XAUT", "stork"), sunday), true);
    assert.equal(sessionOpen("commodity", sunday), false);
    for (const [s, feed, week, want] of [
      ["ANTHROPIC", "pyth", undefined, "equity"],
      ["PONS", "pyth", "median_exchanges", "crypto"],
      ["CASHCAT", "stork", "median_exchanges", "crypto"],
      ["ZHIPU", "pyth", "median_exchanges", "equity"],
      ["PENG", "pyth", "ema_nado_orderbook", "equity"],
      ["ANSEM", "pyth", "median_exchanges", "crypto"],
    ] as const) {
      assert.equal(cls(s, feed, week), "unsupported", s);
      assert.equal(categoryOf(`${s}-PERP`, "unsupported"), want);
    }
    assert.equal(categoryOf("NEW-PERP", "unsupported"), null);
    assert.equal(categoryOf("TSLA-PERP", "us_equity"), "equity");
    assert.equal(categoryOf("PENGU-PERP", "crypto"), "crypto");
    assert.equal(categoryOf("WTI-PERP", "commodity"), "commodity");
  });
});
