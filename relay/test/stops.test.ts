/**
 * Stops under awkward conditions: cancelled or edited while they work, thin books, a late archive, restarts,
 * several stops and entries in one market.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import type { Hex } from "viem";
import { setLogSink } from "../src/log.ts";
import { cancelIntentData, NOTHING, type ConditionalIntent } from "../src/messages.ts";
import { other, rig, VAULT, type Rig } from "./fake.ts";
import { x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const $ = (v: bigint) => Number(v) / 1e18,
  sec = (r: Rig) => BigInt(Math.floor(r.service.now() / 1000));

const world = async (o: Parameters<typeof rig>[0] = {}) => {
  const r = rig(o);
  r.cfg.limits.ordersPerMinute = 200;
  await r.tick();
  r.nado.archiveLagMs = 3000;
  let n = 0;
  const seconds = async (k: number) => {
    for (let i = 0; i < k; i++) {
      r.advance(1000);
      n++;
      (r.client.budget as any).log = [];
      r.service.cache.get(VAULT)!.checkedMs = r.service.now();
      if (n % 5 === 0) await r.tick();
      await r.triggers.tick();
      await r.triggers.idle();
    }
  };
  return { r, seconds };
};

const cond = async (r: Rig, over: Partial<ConditionalIntent> = {}) => {
  const g = await r.signed("ConditionalIntent", {
    productId: 2,
    isBuy: false,
    reduceOnly: true,
    triggerPriceX18: x(985),
    triggerAbove: false,
    trailBps: 0,
    trailX18: 0n,
    amountX18: 0n,
    shareBps: 0,
    limitPriceX18: 0n,
    slippageBps: 30,
    attachedTo: NOTHING,
    expiration: sec(r) + 86_400n,
    ...over,
  });
  return r.triggers.armConditional(g.message, g.signature);
};

const buy = async (r: Rig, size: number, over: object = {}) => {
  const a = await r.submit({ amountX18: x(size), ...over });
  assert.ok(a.accepted, JSON.stringify(a.accepted ? 0 : a.decision.violations));
  return a.order;
};

const rest = (r: Rig, size: number, price: number) =>
  buy(r, size, { orderType: 0, priceX18: x(price), expiration: sec(r) + 3000n });

let nn = 1n << 40n;

const cancel = async (r: Rig, id: Hex) => {
  const m = { vault: VAULT, digests: [id], nonce: ++nn, deadline: sec(r) + 30n };
  return r.service.submitCancel(m, await r.trader.signTypedData(cancelIntentData(57073, r.cfg.factory, m)));
};

const edit = async (r: Rig, id: Hex, over: object) => {
  const g = await r.signed("TriggerEdit", {
    id,
    triggerPriceX18: x(985),
    trailBps: 0,
    trailX18: 0n,
    amountX18: 0n,
    shareBps: 0,
    limitPriceX18: 0n,
    slippageBps: 30,
    expiration: sec(r) + 86_400n,
    ...over,
  } as never);
  return r.triggers.edit(g.message as never, g.signature);
};

const handClose = async (r: Rig, size = 0) => {
  const g = await r.signed("CloseIntent", { productId: 2, amountX18: x(size), slippageBps: 10 });
  const a = await r.service.submitClose(g.message, g.signature);
  assert.ok(a.accepted);
};

/** Runs `f` once, while the relay waits for Nado's answer in the next look of a trigger. */
const during = (r: Rig, f: () => Promise<unknown>) => {
  const look = r.service.look.bind(r.service);
  let done = false;
  (r.service as any).look = async (...a: Parameters<typeof look>) => {
    const z = await look(...a);
    if (!done) {
      done = true;
      await f();
    }
    return z;
  };
  return () => done;
};

const say = (r: Rig, id: Hex) => {
  const t = r.db.trigger(id)!;
  return `${t.status} ${t.reason ?? ""}, ${r.db.ordersOfTrigger(id).length} orders`;
};

describe("cancelled while the relay reads", () => {
  it("a stop with a share", async () => {
    const { r, seconds } = await world();
    await buy(r, 10);
    await seconds(8);
    const s = await cond(r, { shareBps: 5000 });
    r.nado.oracle = x(984);
    let ack: Hex[] = [];
    during(r, async () => {
      ack = await cancel(r, s.id);
    });
    await seconds(5);
    assert.deepEqual(ack, [s.id]);
    assert.equal(r.nado.position, x(10));
    assert.equal(r.db.trigger(s.id)!.status, "cancelled");
  });
  it("a stop that finds no buyer", async () => {
    const { r, seconds } = await world();
    await buy(r, 10);
    await seconds(8);
    const s = await cond(r),
      levels = r.nado.levels.bind(r.nado);
    r.nado.realBook = true;
    r.nado.levels = (side, id) =>
      side === 1
        ? levels(1, id)
        : [100, 200].map((b) => [
            (r.nado.oracle - (r.nado.oracle * BigInt(b)) / 10_000n).toString(),
            x(200).toString(),
          ]);
    r.nado.oracle = x(984);
    let ack: Hex[] = [];
    during(r, async () => {
      ack = await cancel(r, s.id);
    });
    await seconds(5);
    assert.deepEqual(ack, [s.id]);
    r.nado.levels = levels;
    await seconds(10);
    assert.equal(r.nado.position, x(10));
  });
  it("a stop that goes back to armed", async () => {
    const { r, seconds } = await world();
    await buy(r, 10);
    await rest(r, 5, 970);
    await seconds(8);
    const s = await cond(r);
    r.nado.oracle = x(984);
    await seconds(1);
    assert.equal(r.nado.position, 0n);
    let ack: Hex[] = [];
    during(r, async () => {
      ack = await cancel(r, s.id);
    });
    await seconds(8);
    assert.deepEqual(ack, [s.id]);
    assert.equal(r.db.trigger(s.id)!.status, "cancelled");
  });
  it("a stop entry that a rule holds back", async () => {
    const { r, seconds } = await world();
    const s = await cond(r, {
      isBuy: true,
      reduceOnly: false,
      triggerPriceX18: x(1010),
      triggerAbove: true,
      amountX18: x(5),
    });
    r.nado.oracle = x(1011);
    r.nado.spreadBps = 100;
    let ack: Hex[] = [];
    during(r, async () => {
      ack = await cancel(r, s.id);
    });
    await seconds(3);
    assert.deepEqual(ack, [s.id]);
    r.nado.spreadBps = 1;
    await seconds(10);
    assert.equal(r.nado.position, 0n);
  });
});

describe("edited", () => {
  it("to a lower price, answered with 200, while the relay looks for the position", async () => {
    const { r, seconds } = await world();
    await rest(r, 10, 970);
    const s = await cond(r);
    r.nado.oracle = x(984);
    // The entry trades before the relay has heard of it, so it goes and looks.
    const o = r.nado.orders[0]!;
    r.nado.orders = [];
    r.nado.fill(o.digest, x(10), x(970));
    let e: any;
    during(r, async () => {
      e = await edit(r, s.id, { triggerPriceX18: x(950) });
    });
    await seconds(2);
    assert.equal(e?.status, "armed");
    assert.equal(r.nado.position, x(10));
  });
  for (const [name, first, then] of [
    ["an amount", { amountX18: x(10) }, { amountX18: x(6) }],
    ["a share, to an amount", { shareBps: 9000 }, { amountX18: x(6) }],
  ] as const)
    it(`after it went back to armed: ${name}`, async () => {
      const { r, seconds } = await world(),
        levels = r.nado.levels.bind(r.nado);
      await buy(r, 6);
      await rest(r, 6, 970);
      await seconds(8);
      const s = await cond(r, first);
      r.nado.realBook = true;
      r.nado.levels = (a, id) =>
        levels(a, id)
          .slice(0, 1)
          .map(([p]) => [p, x(4).toString()]);
      r.nado.oracle = x(984);
      await seconds(1);
      assert.equal(r.nado.position, x(2));
      r.nado.levels = levels;
      r.nado.realBook = false;
      await handClose(r);
      await seconds(12);
      assert.equal(r.db.trigger(s.id)!.status, "armed");
      r.nado.oracle = x(1000);
      await seconds(2);
      await edit(r, s.id, then);
      const o = r.nado.orders[0]!;
      r.nado.orders = [];
      r.nado.fill(o.digest, x(6), x(970));
      await seconds(8);
      r.nado.oracle = x(984);
      await seconds(15);
      assert.equal(r.nado.position, 0n);
    });
});

describe("an hour", () => {
  it("the relay was down for 61 minutes with a stop at work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stops-")),
      dbPath = join(dir, "a.db"),
      a = await world({ dbPath }),
      r = a.r;
    await buy(r, 10);
    await a.seconds(8);
    const s = await cond(r),
      levels = r.nado.levels.bind(r.nado);
    r.nado.realBook = true;
    r.nado.levels = (q, id) =>
      levels(q, id)
        .slice(0, 1)
        .map(([p]) => [p, x(4).toString()]);
    r.nado.oracle = x(984);
    await a.seconds(1);
    assert.equal(r.nado.position, x(6));
    assert.equal(r.db.trigger(s.id)!.status, "working");
    r.nado.levels = levels;
    r.nado.realBook = false;
    const off = r.service.now() - Date.now();
    r.db.close();
    const b = rig({ dbPath, nado: r.nado, chain: r.chain, trader: r.trader });
    b.advance(off + 61 * 60_000);
    await b.tick();
    b.service.cache.get(VAULT)!.checkedMs = b.service.now();
    for (let i = 0; i < 10; i++) {
      b.advance(1000);
      (b.client.budget as any).log = [];
      await b.triggers.tick();
      await b.triggers.idle();
    }
    assert.equal(b.nado.position, 0n);
  });
  it("the vault was halted for 61 minutes with a stop at work", async () => {
    const { r, seconds } = await world();
    await buy(r, 10);
    await seconds(8);
    await cond(r);
    const levels = r.nado.levels.bind(r.nado);
    r.nado.realBook = true;
    r.nado.levels = (q, id) =>
      levels(q, id)
        .slice(0, 1)
        .map(([p]) => [p, x(4).toString()]);
    r.nado.oracle = x(984);
    await seconds(1);
    assert.equal(r.nado.position, x(6));
    r.nado.levels = levels;
    r.nado.realBook = false;
    r.db.run("UPDATE vaults SET admin_halt=1");
    await seconds(3);
    r.advance(61 * 60_000);
    await seconds(3);
    r.db.run("UPDATE vaults SET admin_halt=0");
    await seconds(10);
    assert.equal(r.nado.position, 0n);
  });
});

describe("closed and opened again", () => {
  it("a stop that has closed all of the position, with another buy resting lower", async () => {
    const { r, seconds } = await world();
    await buy(r, 10);
    await rest(r, 5, 970);
    await seconds(8);
    const s = await cond(r);
    r.nado.oracle = x(984);
    await seconds(10);
    const st = say(r, s.id);
    r.nado.oracle = x(970);
    const o = r.nado.orders[0]!;
    r.nado.orders = [];
    r.nado.fill(o.digest, x(5), x(970));
    await seconds(6);
    assert.equal(st, "done entry_left_open, 1 orders");
    assert.equal(r.nado.position, x(5));
    assert.equal(r.db.ordersOfTrigger(s.id).length, 1);
  });
  it("the same, trailing", async () => {
    const { r, seconds } = await world();
    await buy(r, 10);
    await rest(r, 5, 970);
    await seconds(8);
    const s = await cond(r, { trailBps: 100, triggerPriceX18: 0n });
    await seconds(2);
    r.nado.oracle = x(1020);
    await seconds(2);
    r.nado.oracle = x(1005);
    await seconds(10);
    const st = say(r, s.id);
    r.nado.oracle = x(970);
    const o = r.nado.orders[0]!;
    r.nado.orders = [];
    r.nado.fill(o.digest, x(5), x(970));
    await seconds(6);
    assert.equal(st, "done entry_left_open, 1 orders");
    assert.equal(r.nado.position, x(5));
  });
  for (const lag of [1000, 8000])
    for (const gap of [1, 5, 15])
      it(`archive ${lag / 1000} s late, closed by hand, bought again after ${gap} s: the old entry's stop`, async () => {
        const { r, seconds } = await world();
        r.nado.archiveLagMs = lag;
        const e = await buy(r, 10);
        await seconds(12);
        const s = await cond(r, { attachedTo: e.digest });
        await handClose(r);
        await seconds(gap);
        await buy(r, 6);
        await seconds(12);
        r.nado.oracle = x(984);
        await seconds(12);
        // Bought again within a second or two, the new position cannot be told from the old one, and the stop
        // of the old one closes it.
        assert.equal(r.nado.position, gap === 1 ? 0n : x(6));
        assert.equal(r.db.trigger(s.id)!.status, gap === 1 ? "done" : "cancelled");
      });
  it("liquidated while at work, bought again within 2 s", async () => {
    const { r, seconds } = await world(),
      levels = r.nado.levels.bind(r.nado);
    const e = await buy(r, 10);
    await seconds(8);
    const s = await cond(r, { attachedTo: e.digest });
    r.nado.realBook = true;
    r.nado.levels = (q, id) =>
      levels(q, id)
        .slice(0, 1)
        .map(([p]) => [p, x(4).toString()]);
    r.nado.oracle = x(984);
    await seconds(1);
    assert.equal(r.nado.position, x(6));
    r.nado.position = 0n;
    r.nado.vQuote = 0n;
    r.nado.levels = levels;
    r.nado.realBook = false;
    await seconds(2);
    await r.submit({ amountX18: x(5), priceX18: x(984.5) });
    await seconds(12);
    assert.equal(r.nado.position, x(5));
    assert.equal(r.db.trigger(s.id)!.status, "done");
  });
});

describe("small remainders", () => {
  it("a remainder Nado refuses as too small, in one market, and a real stop in another", async () => {
    const { r, seconds } = await world();
    r.nado.others.set(4, other({ symbol: "ETH-PERP", volume: 5e7, oi: 1e7, size: x(1000) }));
    await buy(r, 10);
    await seconds(8);
    for (const a of [0.02, 0.03]) await cond(r, { amountX18: x(a) });
    r.nado.others.delete(4);
    const real = r.client.placeOrder.bind(r.client);
    (r.client as any).placeOrder = async (...p: any[]) => {
      const m = JSON.stringify(p, (_, q) => (typeof q === "bigint" ? q.toString() : q));
      if (/"amount(X18)?":"-?[1-9]\d{0,16}"/.test(m)) r.nado.next = "refuse";
      return (real as any)(...p);
    };
    await cond(r, { triggerPriceX18: x(980), amountX18: x(5) });
    r.nado.oracle = x(984);
    await seconds(60);
    r.nado.oracle = x(979);
    let k = 0;
    while (r.nado.position > x(5) && k < 120) {
      await seconds(1);
      k++;
    }
    assert.ok(k <= 5);
  });
});

const thin = (r: Rig, size: number) => {
  const levels = r.nado.levels.bind(r.nado);
  r.nado.realBook = true;
  r.nado.levels = (q, id) =>
    levels(q, id)
      .slice(0, 1)
      .map(([p]) => [p, x(size).toString()]);
  return () => {
    r.nado.levels = levels;
    r.nado.realBook = false;
  };
};

const sold = (r: Rig, id: Hex) => r.db.ordersOfTrigger(id).reduce((n, o) => n + $(r.service.heard(o)), 0);

describe("sessions, restarts, remainders and budgets", () => {
  it("a session is revoked while its stop entry is being judged", async () => {
    const { r, seconds } = await world(),
      z = await r.session(),
      g = await r.signed(
        "ConditionalIntent",
        {
          productId: 2,
          isBuy: true,
          reduceOnly: false,
          triggerPriceX18: x(1010),
          triggerAbove: true,
          trailBps: 0,
          trailX18: 0n,
          amountX18: x(5),
          shareBps: 0,
          limitPriceX18: 0n,
          slippageBps: 30,
          attachedTo: NOTHING,
          expiration: sec(r) + 80_000n,
        },
        z.key,
      );
    await r.triggers.armConditional(g.message, g.signature, z.address);
    r.nado.oracle = x(1011);
    r.nado.spreadBps = 100;
    during(r, async () => {
      const m = await r.signed("SessionRevoke", { sessionKey: z.address, cancelOrders: true } as never);
      await r.sessions.revoke(m.message as never, m.signature);
    });
    await seconds(3);
    r.nado.spreadBps = 1;
    await seconds(10);
    assert.equal(r.nado.position, 0n);
  });
  it("five stops with remainders Nado refuses, and a real one", async () => {
    const { r, seconds } = await world();
    await buy(r, 10);
    await seconds(8);
    for (let i = 0; i < 5; i++) await cond(r, { amountX18: x(0.02) });
    await cond(r, { triggerPriceX18: x(980), amountX18: x(5) });
    const real = r.client.placeOrder.bind(r.client);
    (r.client as any).placeOrder = async (...p: any[]) => {
      const s = JSON.stringify(p, (_, q) => (typeof q === "bigint" ? q.toString() : q));
      if (/"-?20000000000000000"/.test(s)) r.nado.next = "refuse";
      return (real as any)(...p);
    };
    r.nado.oracle = x(984);
    await seconds(55);
    r.nado.oracle = x(979);
    let k = 0;
    while (r.nado.position > x(5) && k < 180) {
      await seconds(1);
      k++;
    }
    assert.ok(k <= 12, `${k} s`);
  });
  for (const lag of [1000, 45_000])
    it(`restart with a stop's order just sent, archive ${lag / 1000} s late`, async () => {
      for (const how of ["whole", "attached", "amount", "share"])
        for (const mode of ["ok", "processed_no_answer", "lost"] as const) {
          const dbPath = join(mkdtempSync(join(tmpdir(), "stops-")), "a.db"),
            a = await world({ dbPath }),
            r = a.r;
          r.nado.archiveLagMs = lag;
          await buy(r, 10);
          const e = await buy(r, 8);
          await a.seconds(50);
          const s = await cond(r, {
              ...(how === "whole"
                ? {}
                : how === "attached"
                  ? { attachedTo: e.digest }
                  : how === "amount"
                    ? { amountX18: x(8) }
                    : { shareBps: 5000 }),
            }),
            want = how === "whole" ? 0 : how === "share" ? 9 : 10;
          const undo = thin(r, 4);
          r.nado.oracle = x(984);
          r.nado.next = mode;
          await a.seconds(1);
          undo();
          const off = r.service.now() - Date.now();
          r.db.close();
          const b = rig({ dbPath, nado: r.nado, chain: r.chain, trader: r.trader });
          b.cfg.limits.ordersPerMinute = 200;
          b.advance(off + 2000);
          let k = 0;
          for (; k < 90 && b.db.trigger(s.id)!.status === "working"; k++) {
            b.advance(1000);
            (b.client.budget as any).log = [];
            if (k % 5 === 0) await b.tick();
            b.service.cache.get(VAULT)!.checkedMs = b.service.now();
            await b.triggers.tick();
            await b.triggers.idle();
          }
          assert.equal($(b.nado.position), want);
          b.db.close();
        }
    });
  it("a trailing stop and a stop loss of one entry, an older position under them, short and long", async () => {
    for (const long of [true, false]) {
      const { r, seconds } = await world(),
        sg = long ? 1 : -1,
        open = (n: number) => buy(r, n, { isBuy: long, priceX18: x(1000 + sg * 0.5) });
      await open(10);
      const e = await open(8);
      await seconds(8);
      await cond(r, { isBuy: !long, attachedTo: e.digest, trailBps: 100, triggerPriceX18: 0n });
      await cond(r, {
        isBuy: !long,
        triggerAbove: !long,
        attachedTo: e.digest,
        triggerPriceX18: x(1000 - sg * 5),
      });
      const undo = thin(r, 3);
      r.nado.oracle = x(1000 + sg * 5);
      await seconds(2);
      r.nado.oracle = x(1000 - sg * 7);
      await seconds(25);
      undo();
      await seconds(10);
      assert.equal($(r.nado.position), sg * 10);
    }
  });
  for (const wait of [5, 20, 40, 60, 90])
    for (const lag of [1000, 8000])
      it(`${wait} s after, archive ${lag / 1000} s late, two ladder entries lapse half filled at once, an old position under them`, async () => {
        const { r, seconds } = await world();
        await buy(r, 10);
        await seconds(15);
        const at = sec(r) + 70n,
          one = await buy(r, 8, { orderType: 0, priceX18: x(995), expiration: at }),
          two = await buy(r, 8, { orderType: 0, priceX18: x(994), expiration: at });
        const a = await cond(r, { attachedTo: one.digest }),
          b = await cond(r, { attachedTo: two.digest });
        await seconds(66);
        r.nado.archiveLagMs = lag;
        for (const o of [one, two]) r.nado.fill(o.digest, x(2), o.priceX18);
        for (const o of r.nado.orders) o.unfilled_amount = x(6).toString();
        await seconds(wait);
        r.nado.oracle = x(984);
        await seconds(20);
        assert.deepEqual([sold(r, a.id), sold(r, b.id), $(r.nado.position)], [2, 2, 10]);
      });
  it("budget used up, stop stays at work, then trades", async () => {
    const { r, seconds } = await world();
    await buy(r, 20);
    await seconds(8);
    const s = await cond(r);
    r.db.run(
      "INSERT INTO fills (vault, idx, digest, counterparty, product_id, time, base, quote, fee, notional, cost, is_taker) VALUES (?,1,'0x1','',2,?,'0','0','0','0',?,1)",
      VAULT,
      Number(sec(r)) - 100,
      x(400).toString(),
    );
    r.nado.realBook = true;
    r.nado.oracle = x(984);
    await seconds(600);
    assert.equal(r.nado.position, x(20));
    assert.equal(r.db.trigger(s.id)!.status, "working");
    r.db.run("DELETE FROM fills WHERE digest='0x1'");
    await seconds(60);
    assert.equal(r.nado.position, 0n);
    assert.equal(r.db.trigger(s.id)!.status, "done");
  });
  it("a book that only ever holds a crumb: orders used in an hour", async () => {
    const { r, seconds } = await world();
    await buy(r, 40);
    await seconds(8);
    const s = await cond(r);
    thin(r, 0.02);
    r.nado.oracle = x(984);
    await seconds(600);
    const c: any = await r.service.context(r.service.vault(VAULT));
    const n = r.db.ordersOfTrigger(s.id).length;
    assert.ok(n <= 125, `${n}`);
    assert.equal($(r.nado.position).toFixed(2), (40 - n * 0.02).toFixed(2));
    assert.ok(c.history.ordersLast24h <= 2, "the trader's own orders are not used up");
  });
});

describe("several stops, several entries", () => {
  it("half at a price, the rest at the same price: an older position stays", async () => {
    const { r, seconds } = await world();
    await buy(r, 10);
    const e = await buy(r, 8);
    await seconds(8);
    assert.equal(r.nado.position, x(18));
    await buy(r, 1, { orderType: 0, priceX18: x(970), expiration: sec(r) + 600n });
    const a = await cond(r, { attachedTo: e.digest, amountX18: x(4) }),
      b = await cond(r, { attachedTo: e.digest });
    r.nado.oracle = x(984);
    await seconds(20);
    const sold = [a, b].map((q) => r.db.ordersOfTrigger(q.id).reduce((n, o) => n + $(r.service.heard(o)), 0));
    assert.deepEqual([sold, r.nado.position], [[4, 4], x(10)]);
  });
  it("two stops for two entries, the first has to wait for its price: each closes its own", async () => {
    const { r, seconds } = await world(),
      one = await buy(r, 7),
      two = await buy(r, 4);
    await seconds(8);
    r.nado.spreadBps = 4;
    const a = await cond(r, { attachedTo: one.digest, slippageBps: 1 }),
      b = await cond(r, { attachedTo: two.digest, triggerPriceX18: x(984) });
    r.nado.oracle = x(984.5);
    await seconds(3);
    assert.equal(r.db.trigger(a.id)!.status, "working");
    assert.equal(r.nado.position, x(11));
    r.nado.oracle = x(983);
    await seconds(3);
    assert.equal(r.nado.position, x(7));
    r.nado.spreadBps = 0;
    await seconds(20);
    assert.deepEqual([r.db.trigger(a.id)!.status, r.db.trigger(b.id)!.status], ["done", "done"]);
    assert.equal(r.nado.position, 0n);
  });
  it("two stops for two entries, the first has to wait for its price, the second is larger: each closes its own", async () => {
    const { r, seconds } = await world(),
      one = await buy(r, 7),
      two = await buy(r, 8);
    await seconds(8);
    r.nado.spreadBps = 4;
    const a = await cond(r, { attachedTo: one.digest, slippageBps: 1 }),
      b = await cond(r, { attachedTo: two.digest, triggerPriceX18: x(984) });
    r.nado.oracle = x(984.5);
    await seconds(3);
    assert.equal(r.db.trigger(a.id)!.status, "working");
    assert.equal(r.nado.position, x(15));
    r.nado.oracle = x(983);
    await seconds(3);
    assert.equal(r.nado.position, x(7));
    r.nado.spreadBps = 0;
    await seconds(20);
    assert.deepEqual([r.db.trigger(a.id)!.status, r.db.trigger(b.id)!.status], ["done", "done"]);
    assert.equal(r.nado.position, 0n);
  });
  it("a stop whose entry still rests when the price jumps through both waits for it, and closes what it then buys", async () => {
    const { r, seconds } = await world(),
      e = await buy(r, 10, { orderType: 0, priceX18: x(990), expiration: sec(r) + 600n }),
      sl = await cond(r);
    await seconds(2);
    r.nado.oracle = x(984);
    r.advance(1000);
    await r.triggers.tick();
    await r.triggers.idle();
    const s = r.db.trigger(sl.id)!;
    assert.equal(s.status, "armed");
    assert.equal(r.nado.orders.length, 1);
    r.nado.orders = [];
    r.nado.fill(e.digest, x(10), x(990));
    await seconds(20);
    assert.equal(r.nado.position, 0n);
    assert.equal(r.db.trigger(sl.id)!.status, "done");
  });
});
