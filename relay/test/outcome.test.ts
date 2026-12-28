/**
 * How soon the relay knows what became of an order, and what depends on it: the size of an attached stop, the
 * end of its sibling, what the page shows. The clock is the rig's; each second everything that runs by itself
 * runs once.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import type { Hex } from "viem";
import type { OrderRowDb, TriggerRow } from "../src/db.ts";
import { setLogSink } from "../src/log.ts";
import { NOTHING, type ConditionalIntent } from "../src/messages.ts";
import { shownOpen } from "../src/views.ts";
import { rig, VAULT, type Rig } from "./fake.ts";
import { x } from "./helpers.ts";

before(() => setLogSink(() => undefined));
const wait = (ms: number) => new Promise((z) => setTimeout(z, ms));

/**
 * `warm`: a terminal is open, so Nado's stream is on. The archive is three seconds behind, about what the
 * real one is.
 */
const world = async (warm: boolean) => {
  const r = rig({ warm });
  r.cfg.limits.ordersPerMinute = 200;
  await r.tick();
  if (warm) r.warm!.watch(r.service.vault(VAULT), [2]);
  r.nado.archiveLagMs = 3000;
  let n = 0;
  const second = async (): Promise<void> => {
    r.advance(1000);
    n++;
    (r.client.budget as unknown as { log: unknown[] }).log = [];
    r.service.cache.get(VAULT)!.checkedMs = r.service.now();
    if (warm) {
      r.warm!.tick();
      await wait(3);
      r.nado.tellBook();
      r.warm!.tick();
      await wait(3);
    }
    if (n % 5 === 0) await r.tick();
    await r.triggers.tick();
    await r.triggers.idle();
  };
  const until = async (f: () => boolean, most = 90): Promise<number> => {
    for (let i = 0; i <= most; i++) {
      if (f()) return i;
      await second();
    }
    return most + 1;
  };
  const seconds = async (k: number): Promise<void> => {
    for (let i = 0; i < k; i++) await second();
  };
  if (warm) await seconds(4);
  return { r, second, seconds, until };
};

const attach = async (r: Rig, to: Hex, over: Partial<ConditionalIntent> = {}): Promise<TriggerRow> => {
  const g = await r.signed("ConditionalIntent", {
    productId: 2,
    isBuy: false,
    reduceOnly: true,
    triggerPriceX18: x(950),
    triggerAbove: false,
    trailBps: 0,
    trailX18: 0n,
    amountX18: 0n,
    shareBps: 0,
    limitPriceX18: 0n,
    slippageBps: 30,
    attachedTo: to,
    expiration: BigInt(Math.floor(r.service.now() / 1000) + 86_400),
    ...over,
  });
  return r.triggers.armConditional(g.message, g.signature);
};

const buy = async (r: Rig, size: number, over: object = {}): Promise<OrderRowDb> => {
  const a = await r.submit({ amountX18: x(size), ...over });
  assert.ok(a.accepted, JSON.stringify(a.accepted ? 0 : a.decision.violations));
  return a.order;
};

const resting = (r: Rig, size: number, ttl = 600) =>
  buy(r, size, {
    orderType: 0,
    priceX18: x(990),
    expiration: BigInt(Math.floor(r.service.now() / 1000) + ttl),
  });

/** The book trades with a resting order. */
const trade = (r: Rig, o: OrderRowDb, size: number): void => {
  const b = r.nado.orders.find((y) => y.digest === o.digest)!,
    left = BigInt(b.unfilled_amount as string) - x(size);
  if (left === 0n) r.nado.orders = r.nado.orders.filter((y) => y !== b);
  else b.unfilled_amount = left.toString();
  r.nado.fill(o.digest, x(size), x(990));
};

const shown = (r: Rig, o: OrderRowDb): string => {
  const y = r.db.order(o.digest)!;
  return y.status === "open" && y.told ? y.told.status : y.status;
};

for (const warm of [true, false])
  describe(warm ? "with a terminal open" : "with nobody there", () => {
    it("a stop that fires right after its entry traded sends its order at once, for exactly what the entry bought", async () => {
      const { r, until, second } = await world(warm),
        e = await resting(r, 10),
        sl = await attach(r, e.digest, { triggerPriceX18: x(985) });
      await second();
      r.nado.oracle = x(990);
      trade(r, e, 10);
      r.nado.oracle = x(984);
      await until(() => r.db.ordersOfTrigger(sl.id).length > 0);
      const o = r.db.ordersOfTrigger(sl.id)[0]!;
      assert.equal(o.amountX18, x(10));
      assert.equal(r.nado.position, 0n);
      assert.ok(
        o.createdMs - r.db.trigger(sl.id)!.triggeredMs! < 1500,
        `${o.createdMs - r.db.trigger(sl.id)!.triggeredMs!} ms`,
      );
    });
    it("the same with a part of the entry still open: it is taken back, and Nado's answer says how much had traded", async () => {
      const { r, until, second } = await world(warm);
      await buy(r, 5);
      const e = await resting(r, 10),
        sl = await attach(r, e.digest, { triggerPriceX18: x(985) });
      await second();
      r.nado.oracle = x(990);
      trade(r, e, 6);
      r.nado.oracle = x(984);
      await until(() => r.db.ordersOfTrigger(sl.id).length > 0);
      assert.equal(
        r.db.ordersOfTrigger(sl.id)[0]!.amountX18,
        x(6),
        "six of the entry, not the five that were there before",
      );
      assert.equal(r.nado.position, x(5));
      assert.equal(r.nado.orders.length, 0);
    });
    it("the sibling of a take profit ends once the position is known to be closed, not a minute later", async () => {
      const { r, until, seconds } = await world(warm),
        e = await buy(r, 10),
        sl = await attach(r, e.digest),
        tp = await attach(r, e.digest, { triggerAbove: true, triggerPriceX18: x(1010) });
      await seconds(8);
      r.nado.oracle = x(1011);
      await until(() => r.nado.position === 0n);
      const s = await until(() => r.db.trigger(sl.id)!.status !== "armed");
      assert.ok(s <= 10, `${s} s`);
      await seconds(4);
      assert.deepEqual(
        [r.db.trigger(sl.id)!.status, r.db.trigger(sl.id)!.reason, r.db.trigger(tp.id)!.status],
        ["cancelled", "position_closed", "done"],
      );
    });
    it("a resting order that has traded whole is shown as filled", async () => {
      const { r, until, second } = await world(warm),
        o = await resting(r, 10);
      await second();
      assert.equal(shown(r, o), "open");
      trade(r, o, 4);
      await second();
      assert.equal(shown(r, o), "open", "not before the rest has traded");
      trade(r, o, 6);
      const s = await until(() => shown(r, o) === "filled");
      assert.ok(s <= (warm ? 1 : 7), `${s} s`);
      assert.equal(shownOpen(r.db.liveOrders(VAULT)).length, 0);
    });
  });

describe("only what is certain", () => {
  it("two orders that could both explain the position leave it to the archive", async () => {
    const { r } = await world(false),
      a = await resting(r, 5),
      b = await resting(r, 5);
    r.nado.archiveLagMs = 3_600_000;
    trade(r, a, 5);
    r.advance(1000);
    await r.service.look(r.service.vault(VAULT), 2);
    assert.deepEqual([r.db.order(a.digest)!.told, r.db.order(b.digest)!.told], [null, null]);
  });
  it("a position that something else has changed says nothing about the order", async () => {
    const { r } = await world(false),
      a = await resting(r, 5);
    r.nado.archiveLagMs = 3_600_000;
    r.nado.position += x(3);
    r.advance(1000);
    await r.service.look(r.service.vault(VAULT), 2);
    assert.equal(r.db.order(a.digest)!.told, null);
    assert.equal(r.service.flat(VAULT, 2), false);
  });
  it("an answer from before a trade of another order says nothing either", async () => {
    // The sell order of 5 has not traded. Nado is asked, then a buy of 5 trades and its trade is stored, then
    // the old answer, without it, arrives.
    const { r } = await world(false);
    await buy(r, 5);
    for (let i = 0; i < 6; i++) {
      r.advance(5000);
      await r.tick();
    }
    const s = await buy(r, 5, {
      isBuy: false,
      orderType: 0,
      priceX18: x(1010),
      expiration: BigInt(Math.floor(r.service.now() / 1000) + 600),
    });
    const real = r.client.subaccount.bind(r.client);
    (r.client as unknown as { subaccount: unknown }).subaccount = async (k: never) => {
      const old = await real(k);
      r.db.run("UPDATE positions SET amount=? WHERE vault=?", x(10).toString(), VAULT);
      return old;
    };
    r.advance(1000);
    await r.service.look(r.service.vault(VAULT), 2);
    assert.equal(r.db.order(s.digest)!.told, null);
  });
  it("a gone order that nobody can account for holds a stop up for five seconds, not until the archive catches up", async () => {
    const { r, until, second } = await world(false);
    r.nado.archiveLagMs = 3_600_000;
    const e = await resting(r, 5);
    await resting(r, 5, 700);
    const sl = await attach(r, e.digest, { triggerPriceX18: x(985) });
    await second();
    r.nado.oracle = x(990);
    trade(r, e, 5);
    r.nado.oracle = x(984);
    const s = await until(() => r.nado.position === 0n);
    assert.ok(s <= 9, `${s} s`);
    assert.equal(r.db.ordersOfTrigger(sl.id)[0]!.amountX18, x(5));
  });
  it("the budgets wait for the archive as before: an order shown as filled still holds its part", async () => {
    const { r, second } = await world(true),
      o = await resting(r, 10);
    await second();
    trade(r, o, 10);
    await second();
    assert.equal(shown(r, o), "filled");
    const ctx = await r.service.context(r.service.vault(VAULT), [2]);
    assert.ok(ctx.account.openOrders.some((y) => y.digest === o.digest));
  });
  it("a stop stays while an order may still open the position", async () => {
    const { r, seconds } = await world(true),
      e = await buy(r, 10);
    await resting(r, 5);
    const sl = await attach(r, NOTHING);
    await seconds(6);
    assert.ok(e);
    const g = await r.signed("CloseIntent", { productId: 2, amountX18: 0n, slippageBps: 10 });
    assert.ok((await r.service.submitClose(g.message, g.signature)).accepted);
    await seconds(80);
    assert.equal(r.db.trigger(sl.id)!.status, "armed");
  });
});
