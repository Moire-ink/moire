/** Orders that last, orders that wait for a price, and several orders with one signature. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, describe, it } from "node:test";
import type { Hex } from "viem";
import { Db, type OrderRowDb, type TriggerRow } from "../src/db.ts";
import { setLogSink } from "../src/log.ts";
import {
  messageData,
  NOTHING,
  type CancelAllIntent,
  type CloseAllIntent,
  type ConditionalIntent,
  type LadderIntent,
  type ReplaceIntent,
  type ReverseIntent,
  type TriggerEdit,
} from "../src/messages.ts";
import { ApiError } from "../src/service.ts";
import { stopPrice } from "../src/triggers.ts";
import { abs } from "../src/units.ts";
import { rig, VAULT, ZERO, type Rig } from "./fake.ts";
import { x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const DAY = 86_400,
  HOUR = 3_600_000;

const code =
  (c: string) =>
  (e: unknown): boolean => {
    assert.ok(e instanceof ApiError, String(e));
    assert.equal(e.code, c, e.message);
    return true;
  };

const room = (r: Rig): void => {
  (r.client.budget as unknown as { log: unknown[] }).log = [];
};

const ready = async (o: Parameters<typeof rig>[0] = {}): Promise<Rig> => {
  const r = rig(o);
  r.cfg.limits.ordersPerMinute = 200;
  await r.tick();
  return r;
};

const sec = (r: Rig) => Math.floor(r.service.now() / 1000);
const kinds = (r: Rig) => r.nado.executes.map((e) => e.kind);

const hold = async (r: Rig, size: number): Promise<OrderRowDb> => {
  const a = await r.submit({
    isBuy: size > 0,
    amountX18: x(Math.abs(size)),
    priceX18: x(size > 0 ? 1000.5 : 999.5),
  });
  assert.ok(a.accepted, JSON.stringify(a.accepted ? "" : a.decision.violations));
  await calm(r);
  r.nado.executes = [];
  return a.order;
};

/** Lets fills arrive and orders settle. */
const calm = async (r: Rig, rounds = 3): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    r.advance(20_000);
    room(r);
    await r.tick();
  }
};

const gtc = async (r: Rig, price = 990, size = 5, over: Record<string, unknown> = {}) => {
  const a = await r.submit({
    orderType: 0,
    isBuy: true,
    priceX18: x(price),
    amountX18: x(size),
    expiration: BigInt(sec(r) + 30 * DAY),
    ...over,
  });
  assert.ok(a.accepted, JSON.stringify(a.accepted ? "" : a.decision.violations));
  return a.order;
};

const only = (r: Rig) => {
  const all = r.db.liveStanding(VAULT);
  assert.equal(all.length, 1);
  return all[0]!;
};

/** Time passes for everything that looks after orders. */
const live = async (r: Rig, ms: number, rounds = 1): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    r.advance(ms);
    room(r);
    await r.tick();
    r.standing.tick();
    await r.standing.idle();
  }
};

const watch = async (r: Rig, rounds = 1, step = 5000): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    r.advance(step);
    room(r);
    r.service.cache.get(VAULT)!.checkedMs = r.service.now();
    await r.triggers.tick();
    await r.triggers.idle();
  }
};

const both = async (r: Rig, rounds: number): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    await watch(r);
    await r.tick();
  }
};

const cond = async (r: Rig, over: Partial<ConditionalIntent> = {}): Promise<TriggerRow> => {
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
    attachedTo: NOTHING,
    expiration: BigInt(sec(r) + DAY),
    ...over,
  });
  return r.triggers.armConditional(g.message, g.signature);
};

const breakout = (r: Rig, over: Partial<ConditionalIntent> = {}) =>
  cond(r, {
    isBuy: true,
    reduceOnly: false,
    triggerPriceX18: x(1010),
    triggerAbove: true,
    amountX18: x(5),
    slippageBps: 10,
    ...over,
  });

const edit = async (r: Rig, id: Hex, over: Partial<TriggerEdit> = {}) => {
  const g = await r.signed("TriggerEdit", {
    id,
    triggerPriceX18: x(960),
    trailBps: 0,
    trailX18: 0n,
    amountX18: 0n,
    shareBps: 0,
    limitPriceX18: 0n,
    slippageBps: 30,
    expiration: BigInt(sec(r) + DAY),
    ...over,
  });
  return r.triggers.edit(g.message, g.signature);
};

const reverse = async (r: Rig, over: Partial<ReverseIntent> = {}) => {
  const g = await r.signed("ReverseIntent", { productId: 2, slippageBps: 10, ...over });
  return r.service.submitReverse(g.message, g.signature);
};

const closeAll = async (r: Rig, over: Partial<CloseAllIntent> = {}) => {
  const g = await r.signed("CloseAllIntent", { slippageBps: 10, cancelOrders: false, ...over });
  return { g, results: await r.service.submitCloseAll(g.message, g.signature) };
};

const cancelAll = async (r: Rig, over: Partial<CancelAllIntent> = {}) => {
  const g = await r.signed("CancelAllIntent", { productId: 0, triggers: false, ...over });
  return r.service.submitCancelAll(g.message, g.signature);
};

const ladder = async (r: Rig, over: Partial<LadderIntent> = {}) => {
  const g = await r.signed("LadderIntent", {
    productId: 2,
    isBuy: true,
    fromPriceX18: x(999),
    toPriceX18: x(990),
    count: 10,
    amountX18: x(20),
    sizing: 0,
    orderType: 0,
    expiration: BigInt(sec(r) + 600),
    ...over,
  });
  return { g, res: await r.service.submitLadder(g.message, g.signature) };
};

const st = (r: Rig, t: { id: string }) => {
  const y = r.db.trigger(t.id)!;
  return [y.status, y.reason];
};

describe("limit orders that last", () => {
  it("at Nado it never has more than an hour, and is renewed in one step before that, for as long as it was signed", async () => {
    const r = await ready(),
      o = await gtc(r),
      s = only(r);
    assert.equal(s.id, o.id);
    assert.equal(o.standingId, o.id);
    assert.ok(o.expiration <= sec(r) + 3600);
    assert.equal(s.expiration, sec(r) + 30 * DAY);
    r.nado.executes = [];
    for (let h = 0; h < 5; h++) {
      await live(r, 4 * 60_000, 15);
      assert.equal(r.nado.orders.length, 1);
      assert.ok(Number(r.nado.orders[0]!.expiration) <= sec(r) + 3600);
      assert.equal(r.nado.orders[0]!.price_x18, x(990).toString());
    }
    assert.ok(kinds(r).length >= 4);
    assert.ok(
      kinds(r).every((k) => k === "cancel_and_place"),
      kinds(r).join(),
    );
    assert.equal(r.db.standing(s.id)!.digest, r.nado.orders[0]!.digest);
    assert.equal(r.db.order(r.nado.orders[0]!.digest)!.kind, "renewal");
    assert.equal(r.db.attemptsSince(VAULT, 0), 1, "renewals are not the trader's orders");
  });
  it("up to an hour it stays an ordinary order; too long or a taker is refused as before", async () => {
    const r = await ready();
    const a = await gtc(r, 990, 5, { expiration: BigInt(sec(r) + 3000) });
    assert.equal(a.standingId, null);
    assert.equal(r.db.liveStanding().length, 0);
    for (const over of [
      { expiration: BigInt(sec(r) + 31 * DAY), orderType: 0 as const, priceX18: x(990) },
      { expiration: BigInt(sec(r) + 2 * DAY) },
      { expiration: BigInt(sec(r) + 2 * DAY), reduceOnly: true, isBuy: false },
    ]) {
      const b = await r.submit(over);
      assert.ok(!b.accepted);
      assert.ok(b.decision.violations.some((q) => q.code === "BAD_EXPIRATION"));
    }
  });
  it("only what has not traded is renewed, and it ends when all of it has", async () => {
    const r = await ready(),
      o = await gtc(r);
    r.nado.orders[0]!.unfilled_amount = x(2).toString();
    r.nado.fill(o.digest, x(3), x(990));
    await live(r, 20_000, 3);
    await live(r, 56 * 60_000);
    assert.equal(r.nado.orders.length, 1);
    assert.equal(r.nado.orders[0]!.amount, x(2).toString());
    assert.equal(r.standing.filledOf(o.id), x(3));
    const last = r.nado.orders[0]!;
    r.nado.orders = [];
    r.nado.fill(last.digest, x(2), x(990));
    await live(r, 20_000, 5);
    assert.equal(r.db.standing(o.id)!.status, "done");
    assert.equal(r.nado.position, x(5));
    await live(r, 20 * 60_000, 4);
    assert.equal(r.nado.orders.length, 0);
  });
  it("the relay was away: the order lapsed at Nado, and one comes back, not two", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-")),
      path = join(dir, "a.db"),
      a = rig({ dbPath: path });
    await a.tick();
    const o = await gtc(a);
    a.db.close();
    const b = rig({ dbPath: path, nado: a.nado, chain: a.chain, trader: a.trader });
    b.advance(5 * HOUR);
    await b.tick();
    assert.equal(b.nado.orders.length, 0, "nothing of ours outlives our checks by more than an hour");
    await live(b, 20_000, 6);
    assert.equal(b.nado.orders.length, 1);
    assert.equal(b.nado.orders[0]!.amount, x(5).toString());
    assert.equal(only(b).id, o.id);
    b.db.close();
    rmSync(dir, { recursive: true });
  });
  it("no answer to a renewal: nothing more is sent until it is known which one lives", async () => {
    const r = await ready();
    await gtc(r);
    r.nado.executes = [];
    r.nado.next = "processed_no_answer";
    const renewals = () => kinds(r).filter((k) => k === "cancel_and_place").length;
    await live(r, 56 * 60_000);
    assert.equal(renewals(), 1);
    await live(r, 20_000, 8);
    assert.equal(r.nado.orders.length, 1);
    assert.equal(renewals(), 1);
    assert.equal(only(r).digest, r.nado.orders[0]!.digest);
    const q = await ready();
    const o = await gtc(q);
    q.nado.next = "lost";
    await live(q, 56 * 60_000);
    assert.equal(q.nado.orders[0]!.digest, o.digest);
    await live(q, 20_000, 14);
    await live(q, 60_000, 4);
    assert.equal(q.nado.orders.length, 1);
    assert.notEqual(q.nado.orders[0]!.digest, o.digest);
  });
  it("every renewal passes all rules anew: what they forbid ends it, for good", async () => {
    const r = await ready(),
      o = await gtc(r, 999, 50);
    r.chain.snap = { ...r.chain.snap, maxLeverageX100: 100 };
    await live(r, 56 * 60_000);
    assert.deepEqual([r.db.standing(o.id)!.status, r.nado.orders.length], ["cancelled", 0]);
    assert.match(r.db.standing(o.id)!.reason!, /LEVERAGE|leverage/);
    r.chain.snap = { ...r.chain.snap, maxLeverageX100: 300 };
    await live(r, 60_000, 5);
    assert.equal(r.nado.orders.length, 0, "it does not come back by itself");
  });
  it("the price ran through it: pulled at once by the keeper, not at the next renewal, and it stays away", async () => {
    const r = await ready(),
      o = await gtc(r, 999);
    r.nado.oracle = x(980);
    await live(r, 5000, 2);
    assert.equal(r.nado.orders.length, 0);
    assert.equal(r.db.standing(o.id)!.status, "cancelled");
    r.nado.oracle = x(1000);
    await live(r, 60_000, 4);
    assert.equal(r.nado.orders.length, 0);
  });
  it("while the vault may only reduce it waits, and comes back; a halt ends it", async () => {
    const r = await ready(),
      o = await gtc(r);
    r.db.run("UPDATE vaults SET foreign_flag=1");
    await live(r, 20_000, 4);
    assert.equal(r.nado.orders.length, 0);
    assert.equal(only(r).status, "waiting");
    r.db.run("UPDATE vaults SET foreign_flag=0");
    await live(r, 31_000, 3);
    assert.equal(r.nado.orders.length, 1);
    assert.equal(only(r).status, "live");
    assert.equal(only(r).id, o.id);
    r.db.run("UPDATE vaults SET admin_halt=1");
    await live(r, 20_000, 5);
    assert.equal(r.nado.orders.length, 0);
    assert.equal(r.db.standing(o.id)!.status, "cancelled");
    r.db.run("UPDATE vaults SET admin_halt=0");
    await live(r, 60_000, 4);
    assert.equal(r.nado.orders.length, 0);
  });
  it("cancel by its id, by the digest of today's order or with cancel-all ends it, also while it waits", async () => {
    const r = await ready(),
      { cancelIntentData } = await import("../src/messages.ts");
    let n = 1n;
    const cancel = async (digests: Hex[]) => {
      r.advance(11_000);
      const m = { vault: VAULT, digests, nonce: ++n, deadline: BigInt(sec(r) + 30) };
      return r.service.submitCancel(
        m,
        await r.trader.signTypedData(cancelIntentData(57073, r.cfg.factory, m)),
      );
    };
    const a = await gtc(r);
    await live(r, 56 * 60_000);
    assert.ok((await cancel([a.id as Hex])).includes(r.db.standing(a.id)!.digest!));
    assert.equal(r.nado.orders.length, 0);
    assert.equal(r.db.standing(a.id)!.status, "cancelled");
    const b = await gtc(r);
    await live(r, 56 * 60_000);
    await cancel([r.nado.orders[0]!.digest as Hex]);
    assert.equal(r.db.standing(b.id)!.status, "cancelled");
    const c = await gtc(r);
    await cancel([]);
    assert.equal(r.db.standing(c.id)!.status, "cancelled");
    const d = await gtc(r);
    r.db.run("UPDATE vaults SET foreign_flag=1");
    await live(r, 20_000, 4);
    assert.equal(r.db.standing(d.id)!.status, "waiting");
    assert.deepEqual(await cancel([d.id as Hex]), [d.id]);
    r.db.run("UPDATE vaults SET foreign_flag=0");
    await live(r, 60_000, 4);
    assert.equal(r.nado.orders.length, 0);
  });
  it("replaced by its id: the old one is over, the new one stands", async () => {
    const r = await ready(),
      a = await gtc(r);
    await live(r, 56 * 60_000);
    const g = await r.signed("ReplaceIntent", {
        ...r.intent({
          orderType: 0,
          priceX18: x(985),
          amountX18: x(4),
          expiration: BigInt(sec(r) + 2 * DAY),
        }),
        replaces: a.id,
      } as ReplaceIntent),
      b = await r.service.submitReplace(g.message, g.signature);
    assert.ok(b.accepted);
    assert.equal(r.nado.orders.length, 1);
    assert.equal(r.db.standing(a.id)!.status, "cancelled");
    assert.equal(only(r).id, b.order.id);
    assert.equal(only(r).expiration, sec(r) + 2 * DAY);
    await live(r, 56 * 60_000);
    assert.equal(r.nado.orders[0]!.price_x18, x(985).toString());
  });
  it("the same intent again returns the order that stands for it now", async () => {
    const r = await ready(),
      i = r.intent({ orderType: 0, priceX18: x(990), expiration: BigInt(sec(r) + DAY) }),
      g = await r.sign(i);
    await r.service.submitIntent(i, g);
    await live(r, 56 * 60_000);
    const a = await r.service.submitIntent(i, g);
    assert.ok(a.accepted);
    assert.equal(a.order.digest, r.nado.orders[0]!.digest);
    assert.equal(r.nado.orders.length, 1);
  });
  it("outlives its session, but not a revoke that takes its orders back, nor a refused trader", async () => {
    const make = async () => {
      const r = await ready(),
        k = await r.session(600),
        i = r.intent({ orderType: 0, priceX18: x(990), expiration: BigInt(sec(r) + DAY) }),
        a = await r.service.submitIntent(
          i,
          await k.key.signTypedData(
            (await import("../src/messages.ts")).orderIntentData(57073, r.cfg.factory, i),
          ),
          k.address,
        );
      assert.ok(a.accepted);
      return { r, k, o: a.order };
    };
    const a = await make();
    await live(a.r, 56 * 60_000);
    assert.equal(a.r.nado.orders.length, 1);
    assert.notEqual(a.r.nado.orders[0]!.digest, a.o.digest, "renewed after the session");
    const g = await a.r.signed("SessionRevoke", { sessionKey: ZERO, cancelOrders: true });
    await a.r.sessions.revoke(g.message, g.signature);
    assert.equal(a.r.nado.orders.length, 0);
    assert.equal(a.r.db.standing(a.o.id)!.status, "cancelled");
    const b = await make();
    b.r.service.gate = { require: async () => undefined, refused: () => true } as never;
    await live(b.r, 6000, 2);
    assert.equal(b.r.nado.orders.length, 0);
    assert.equal(b.r.db.standing(b.o.id)!.status, "cancelled");
  });
  it("waiting ones take up room too", async () => {
    const r = await ready();
    r.cfg.limits.maxOpenOrders = 3;
    for (let k = 0; k < 3; k++) await gtc(r, 990 - k, 1);
    r.db.run("UPDATE vaults SET foreign_flag=1");
    await live(r, 20_000, 4);
    assert.equal(r.nado.orders.length, 0);
    r.db.run("UPDATE vaults SET foreign_flag=0");
    await r.tick();
    await assert.rejects(gtc(r, 980, 1), code("TOO_MANY_ORDERS"));
  });
  it("a closing vault has none", async () => {
    const r = await ready(),
      o = await gtc(r);
    r.chain.snap = { ...r.chain.snap, status: "Closing" };
    await live(r, 6000, 3);
    assert.equal(r.db.standing(o.id)!.status, "cancelled");
    assert.equal(r.nado.orders.length, 0);
  });
  it("Nado refuses it from the start: nothing stands", async () => {
    const r = await ready();
    r.nado.next = "refuse";
    await assert.rejects(gtc(r), code("NADO_REJECTED"));
    assert.equal(r.db.liveStanding().length, 0);
    await live(r, 60_000, 3);
    assert.equal(r.nado.orders.length, 0);
  });
});

describe("stop orders that open", () => {
  it("fires once, as one order that every rule has judged", async () => {
    const r = await ready(),
      t = await breakout(r);
    await watch(r, 3);
    assert.equal(r.nado.executes.length, 0);
    r.nado.oracle = x(1011);
    await watch(r, 4);
    assert.equal(r.nado.position, x(5));
    assert.deepEqual(kinds(r), ["place_order"]);
    assert.deepEqual(st(r, t), ["done", null]);
    const o = r.db.ordersOfTrigger(t.id)[0]!;
    assert.equal(o.reduceOnly, false);
    assert.ok(o.priceX18 <= (x(1011) * 10010n) / 10_000n);
    r.nado.oracle = x(1000);
    await watch(r);
    r.nado.oracle = x(1020);
    await watch(r, 4);
    assert.equal(r.nado.position, x(5));
  });
  it("sell below; and the reverse of both", async () => {
    const r = await ready(),
      t = await breakout(r, { isBuy: false, triggerPriceX18: x(990), triggerAbove: false });
    r.nado.oracle = x(989);
    await watch(r, 2);
    assert.equal(r.nado.position, x(-5));
    assert.equal(st(r, t)[0], "done");
    const q = await ready();
    await breakout(q, { triggerPriceX18: x(980), triggerAbove: false });
    q.nado.oracle = x(979);
    await watch(q, 2);
    assert.equal(q.nado.position, x(5));
  });
  it("no answer from Nado: it is never sent a second time", async () => {
    for (const next of ["lost", "processed_no_answer"] as const) {
      const r = await ready(),
        t = await breakout(r);
      r.nado.oracle = x(1011);
      r.nado.next = next;
      await watch(r);
      await both(r, 20);
      assert.equal(kinds(r).filter((k) => k === "place_order").length, 1);
      assert.equal(r.nado.position, next === "lost" ? 0n : x(5));
      assert.equal(st(r, t)[0], "done");
      assert.equal(r.db.ordersOfTrigger(t.id)[0]!.status, next === "lost" ? "failed" : "filled");
    }
  });
  it("a restart between sending and noting it down does not send again", async () => {
    const r = await ready(),
      t = await breakout(r);
    r.nado.oracle = x(1011);
    await watch(r);
    r.db.run("UPDATE triggers SET status='working'");
    await watch(r, 3);
    assert.equal(kinds(r).length, 1);
    assert.equal(st(r, t)[0], "done");
  });
  it("no way around leverage, the band or the mode", async () => {
    const r = await ready(),
      t = await breakout(r, { amountX18: x(100) });
    r.nado.oracle = x(1011);
    await watch(r, 3);
    assert.equal(r.nado.executes.length, 0);
    await watch(r, 1, 70_000);
    assert.equal(st(r, t)[0], "failed");
    assert.match(st(r, t)[1]!, /LEVERAGE/);
    assert.ok(r.db.rejections(VAULT, 5).some((q) => q.kind === "trigger"));
    const q = await ready(),
      u = await breakout(q);
    q.db.run("UPDATE vaults SET foreign_flag=1");
    q.nado.oracle = x(1011);
    await watch(q, 3);
    assert.equal(q.nado.executes.length, 0);
    assert.match(st(q, u)[1]!, /REDUCE_ONLY_MODE/);
    q.db.run("UPDATE vaults SET foreign_flag=0");
    await watch(q, 2);
    assert.equal(q.nado.position, x(5), "within the minute it may still go");
  });
  it("reached during a halt it is over: it does not open anything when the halt ends", async () => {
    const r = await ready(),
      t = await breakout(r);
    r.db.run("UPDATE vaults SET admin_halt=1");
    r.nado.oracle = x(1011);
    await watch(r, 2);
    assert.deepEqual(st(r, t), ["failed", "VAULT_HALTED"]);
    r.db.run("UPDATE vaults SET admin_halt=0");
    await watch(r, 3);
    assert.equal(r.nado.executes.length, 0);
  });
  it("goes with a refused trader and a closing vault", async () => {
    const r = await ready(),
      t = await breakout(r);
    r.service.gate = { require: async () => undefined, refused: () => true } as never;
    r.nado.oracle = x(1011);
    await watch(r, 2);
    assert.equal(st(r, t)[0], "cancelled");
    assert.equal(r.nado.executes.length, 0);
    const q = await ready(),
      u = await breakout(q);
    q.chain.snap = { ...q.chain.snap, status: "Closing" };
    await calm(q);
    await watch(q);
    assert.equal(st(q, u)[0], "cancelled");
  });
  it("with a limit it rests at that price, not beyond the maker band, and lasts as long as it was signed for", async () => {
    const r = await ready(),
      t = await breakout(r, { limitPriceX18: x(1050) });
    r.nado.oracle = x(1011);
    await watch(r, 2);
    assert.equal(r.nado.orders.length, 1);
    assert.ok(BigInt(r.nado.orders[0]!.price_x18 as string) <= (x(1011) * 10010n) / 10_000n);
    const s = only(r);
    assert.equal(s.id, t.id);
    assert.equal(r.db.trigger(t.id)!.standingId, t.id);
    await live(r, 56 * 60_000);
    assert.equal(r.nado.orders.length, 1);
    assert.equal(only(r).id, t.id);
    const q = await ready();
    await breakout(q, { limitPriceX18: x(1005) });
    q.nado.oracle = x(1011);
    await watch(q, 2);
    assert.equal(q.nado.orders[0]!.price_x18, x(1005).toString());
  });
  it("is refused when it makes no sense", async () => {
    const r = await ready();
    for (const over of [
      { amountX18: 0n },
      { shareBps: 5000 },
      { trailBps: 100 },
      { slippageBps: 31 },
      { triggerPriceX18: 0n },
      { attachedTo: `0x${"1".repeat(64)}` as Hex },
      { limitPriceX18: x(1005) + 1n },
    ])
      await assert.rejects(breakout(r, over), code("BAD_INTENT"));
    await assert.rejects(breakout(r, { triggerPriceX18: x(1000) }), code("TRIGGER_ALREADY_MET"));
  });
});

describe("take profit and stop loss of an entry, in levels", () => {
  it("nothing happens before the entry trades; then the sizes are of what it filled", async () => {
    const r = await ready(),
      e = await gtc(r, 990, 10),
      sl = await cond(r, { attachedTo: e.digest }),
      tp = await cond(r, {
        attachedTo: e.digest,
        triggerAbove: true,
        triggerPriceX18: x(1020),
        shareBps: 5000,
      });
    assert.equal(r.db.trigger(sl.id)!.active, false);
    r.nado.oracle = x(1025);
    await watch(r, 3);
    assert.equal(r.nado.executes.filter((k) => k.kind === "place_order").length, 1);
    assert.equal(st(r, tp)[0], "armed");
    r.nado.oracle = x(1000);
    r.nado.orders[0]!.unfilled_amount = x(4).toString();
    r.nado.fill(e.digest, x(6), x(990));
    await calm(r);
    await watch(r);
    assert.equal(r.db.trigger(sl.id)!.active, true);
    r.nado.oracle = x(1021);
    await both(r, 6);
    assert.equal(r.nado.position, x(3), "half of the six");
    assert.equal(st(r, tp)[0], "done");
    assert.equal(r.nado.orders.length, 0, "the rest of the entry is taken back");
    assert.equal(r.db.standing(e.id)!.status, "cancelled");
    assert.equal(st(r, sl)[0], "armed");
    r.nado.oracle = x(949);
    await both(r, 6);
    assert.equal(r.nado.position, 0n);
    assert.equal(st(r, sl)[0], "done");
  });
  it("two halves close all of it, one stop is left with nothing", async () => {
    const r = await ready(),
      e = await hold(r, 10),
      a = await cond(r, {
        attachedTo: e.digest,
        triggerAbove: true,
        triggerPriceX18: x(1010),
        shareBps: 5000,
      }),
      b = await cond(r, {
        attachedTo: e.digest,
        triggerAbove: true,
        triggerPriceX18: x(1020),
        shareBps: 5000,
      }),
      sl = await cond(r, { attachedTo: e.digest });
    r.nado.oracle = x(1011);
    await both(r, 5);
    assert.equal(r.nado.position, x(5));
    r.nado.oracle = x(1021);
    await both(r, 5);
    assert.equal(r.nado.position, 0n);
    assert.deepEqual([st(r, a)[0], st(r, b)[0]], ["done", "done"]);
    await both(r, 16);
    assert.deepEqual(st(r, sl), ["cancelled", "position_closed"]);
  });
  it("both levels at once, too", async () => {
    const r = await ready(),
      e = await hold(r, 10);
    for (const p of [1010, 1020])
      await cond(r, { attachedTo: e.digest, triggerAbove: true, triggerPriceX18: x(p), shareBps: 3000 });
    r.nado.oracle = x(1021);
    await both(r, 8);
    assert.equal(r.nado.position, x(4));
  });
  it("leaves alone what belongs to another entry", async () => {
    const r = await ready(),
      e = await hold(r, 10);
    await hold(r, 10);
    const tp = await cond(r, {
        attachedTo: e.digest,
        triggerAbove: true,
        triggerPriceX18: x(1010),
        shareBps: 5000,
      }),
      sl = await cond(r, { attachedTo: e.digest });
    r.nado.oracle = x(1011);
    await both(r, 5);
    assert.equal(r.nado.position, x(15));
    r.nado.oracle = x(949);
    await both(r, 6);
    assert.equal(r.nado.position, x(10), "ten of the first entry, not fifteen");
    assert.deepEqual([st(r, tp)[0], st(r, sl)[0]], ["done", "done"]);
  });
  it("ends with an entry that never traded; needs an entry of this vault on the other side", async () => {
    const r = await ready(),
      e = await gtc(r, 990, 5, { expiration: BigInt(sec(r) + 600) }),
      sl = await cond(r, { attachedTo: e.digest });
    await assert.rejects(cond(r, { attachedTo: e.digest, isBuy: true }), code("BAD_INTENT"));
    await assert.rejects(cond(r, { attachedTo: `0x${"1".repeat(64)}` }), code("BAD_INTENT"));
    await cancelAll(r);
    await both(r, 12);
    assert.deepEqual(st(r, sl), ["cancelled", "entry_ended"]);
    await assert.rejects(cond(r, { attachedTo: e.digest }), code("NO_POSITION"));
  });
  it("can be attached to a stop entry, and the price may reach the stop before the archive knows of the fill", async () => {
    const r = await ready(),
      e = await breakout(r),
      sl = await cond(r, { attachedTo: e.id, triggerPriceX18: x(1005) });
    r.nado.archiveLagMs = 3_600_000;
    r.nado.oracle = x(1011);
    await watch(r, 2);
    assert.equal(r.nado.position, x(5));
    r.nado.oracle = x(1004);
    await watch(r, 6);
    assert.equal(r.nado.position, 0n);
    assert.notEqual(st(r, sl)[0], "armed");
  });
  it("shares and amounts without an entry never close more than was asked, even if the position grows meanwhile", async () => {
    const r = await ready();
    await hold(r, 10);
    r.nado.realBook = true;
    const levels = r.nado.levels;
    r.nado.levels = (side) =>
      side === 1
        ? levels.call(r.nado, 1)
        : [
            [(r.nado.oracle - x(0.1)).toString(), x(2).toString()],
            [(r.nado.oracle - x(60)).toString(), x(300).toString()],
          ];
    await cond(r, { triggerAbove: true, triggerPriceX18: x(1010), amountX18: x(4) });
    r.nado.oracle = x(1011);
    await watch(r);
    assert.equal(r.nado.position, x(8));
    await calm(r);
    r.nado.levels = levels;
    r.nado.position += x(5);
    r.nado.vQuote -= x(5055);
    await both(r, 12);
    assert.equal(r.nado.position, x(11), "four, not nine");
  });
});

describe("take profit with a limit", () => {
  it("never worse than its price, asks nobody while the price is away, and goes on until it expires", async () => {
    const r = await ready();
    await hold(r, 10);
    const t = await cond(r, { triggerAbove: true, triggerPriceX18: x(1010), limitPriceX18: x(1010) });
    r.nado.realBook = true;
    r.nado.oracle = x(1010);
    await watch(r, 1);
    assert.equal(r.nado.executes.length, 0, "the best bid is a little below");
    assert.deepEqual(st(r, t), ["working", "NO_LIQUIDITY_AT_PRICE"]);
    r.nado.oracle = x(960);
    await watch(r, 1, 2 * HOUR);
    assert.equal(st(r, t)[0], "working");
    r.nado.oracle = x(1012);
    await watch(r, 3);
    assert.equal(r.nado.position, 0n);
    assert.equal(r.db.ordersOfTrigger(t.id)[0]!.priceX18 >= x(1010), true);
  });
  it("a stop loss closes all while a take profit is stuck", async () => {
    const r = await ready(),
      e = await hold(r, 10);
    await cond(r, {
      attachedTo: e.digest,
      triggerAbove: true,
      triggerPriceX18: x(1010),
      limitPriceX18: x(1011),
      shareBps: 5000,
    });
    await cond(r, { attachedTo: e.digest });
    r.nado.realBook = true;
    r.nado.oracle = x(1010);
    await watch(r, 2);
    assert.equal(r.nado.position, x(10));
    r.nado.oracle = x(949);
    await both(r, 20);
    assert.equal(r.nado.position, 0n);
    assert.equal(r.db.liveTriggers(VAULT).length, 0);
  });
  it("expires", async () => {
    const r = await ready();
    await hold(r, 10);
    const t = await cond(r, {
      triggerAbove: true,
      triggerPriceX18: x(1010),
      limitPriceX18: x(1011),
      expiration: BigInt(sec(r) + 600),
    });
    r.nado.realBook = true;
    r.nado.oracle = x(1010);
    await watch(r, 2);
    await watch(r, 1, 700_000);
    assert.equal(st(r, t)[0], "expired");
    assert.equal(r.nado.position, x(10));
  });
});

describe("trailing stop", () => {
  it("follows the best price and fires at the distance; the best price survives a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-")),
      path = join(dir, "a.db"),
      r = await ready({ dbPath: path });
    await hold(r, 10);
    const t = await cond(r, { triggerPriceX18: 0n, trailBps: 200 });
    for (const p of [1000, 1010, 1050, 1035]) {
      r.nado.oracle = x(p);
      await watch(r);
    }
    assert.equal(r.db.trigger(t.id)!.peakX18, x(1050));
    assert.equal(stopPrice(r.db.trigger(t.id)!), x(1029));
    assert.equal(r.nado.position, x(10));
    r.db.close();
    const b = rig({ dbPath: path, nado: r.nado, chain: r.chain, trader: r.trader });
    b.advance(200_000);
    await b.tick();
    b.nado.oracle = x(1030);
    await watch(b);
    assert.equal(b.nado.position, x(10));
    b.nado.oracle = x(1028);
    await watch(b, 3);
    assert.equal(b.nado.position, 0n);
    b.db.close();
    rmSync(dir, { recursive: true });
  });
  it("starts only at its start price; by price distance; for a short", async () => {
    const r = await ready();
    await hold(r, 10);
    const t = await cond(r, { triggerPriceX18: x(1020), triggerAbove: true, trailX18: x(15) });
    r.nado.oracle = x(980);
    await watch(r, 2);
    assert.equal(r.db.trigger(t.id)!.active, false);
    assert.equal(r.nado.position, x(10));
    r.nado.oracle = x(1020);
    await watch(r);
    assert.equal(r.db.trigger(t.id)!.active, true);
    r.nado.oracle = x(1005);
    await watch(r, 2);
    assert.equal(r.nado.position, 0n);
    const q = await ready();
    await hold(q, -10);
    await cond(q, { isBuy: true, triggerPriceX18: 0n, trailBps: 100 });
    for (const p of [950, 958]) {
      q.nado.oracle = x(p);
      await watch(q);
    }
    assert.equal(q.nado.position, x(-10));
    q.nado.oracle = x(960);
    await watch(q, 2);
    assert.equal(q.nado.position, 0n);
  });
  it("one distance of a sane size, no limit price", async () => {
    const r = await ready();
    await hold(r, 10);
    for (const over of [
      { trailBps: 9 },
      { trailBps: 5001 },
      { trailBps: 100, trailX18: x(5) },
      { trailX18: x(0.5) },
      { trailBps: 100, limitPriceX18: x(900) },
    ])
      await assert.rejects(cond(r, { triggerPriceX18: 0n, ...over }), code("BAD_INTENT"));
  });
  it("attached: trails only from the fill on", async () => {
    const r = await ready(),
      e = await gtc(r, 990, 5),
      t = await cond(r, { attachedTo: e.digest, triggerPriceX18: 0n, trailBps: 100 });
    r.nado.oracle = x(1100);
    await watch(r);
    assert.equal(r.db.trigger(t.id)!.peakX18, null);
    r.nado.oracle = x(1000);
    r.nado.orders = [];
    r.nado.fill(e.digest, x(5), x(990));
    await calm(r);
    await watch(r, 2);
    assert.equal(r.db.trigger(t.id)!.peakX18, x(1000));
    assert.equal(r.nado.position, x(5));
    r.nado.oracle = x(989);
    await both(r, 4);
    assert.equal(r.nado.position, 0n);
  });
});

describe("changing one in place", () => {
  it("same id, new values; to break-even; the old price no longer counts", async () => {
    const r = await ready();
    await hold(r, 10);
    const t = await cond(r);
    assert.equal((await edit(r, t.id, { triggerPriceX18: x(999), amountX18: x(4) })).id, t.id);
    r.nado.oracle = x(998);
    await watch(r, 4);
    assert.equal(r.nado.position, x(6));
    await assert.rejects(edit(r, t.id), code("TRIGGER_FIRED"));
  });
  it("is checked like a new one, keeps the peak, and works once per signature", async () => {
    const r = await ready();
    await hold(r, 10);
    const t = await cond(r, { triggerPriceX18: 0n, trailBps: 300 });
    r.nado.oracle = x(1040);
    await watch(r);
    await edit(r, t.id, { triggerPriceX18: 0n, trailBps: 100 });
    assert.equal(r.db.trigger(t.id)!.peakX18, x(1040));
    assert.equal(stopPrice(r.db.trigger(t.id)!), x(1029.6));
    for (const over of [
      { slippageBps: 31 },
      { triggerPriceX18: 0n },
      { shareBps: 5000, amountX18: x(1) },
      { expiration: BigInt(sec(r) + 40 * DAY) },
    ])
      await assert.rejects(edit(r, t.id, over), code("BAD_INTENT"));
    await assert.rejects(edit(r, t.id, { triggerPriceX18: x(1041) }), code("TRIGGER_ALREADY_MET"));
    await assert.rejects(edit(r, `0x${"1".repeat(64)}`), code("NOT_FOUND"));
    const g = await r.signed("TriggerEdit", {
      id: t.id,
      triggerPriceX18: x(900),
      trailBps: 0,
      trailX18: 0n,
      amountX18: 0n,
      shareBps: 0,
      limitPriceX18: 0n,
      slippageBps: 30,
      expiration: BigInt(sec(r) + DAY),
    });
    await r.triggers.edit(g.message, g.signature);
    await edit(r, t.id, { triggerPriceX18: x(910) });
    await r.triggers.edit(g.message, g.signature);
    assert.equal(r.db.trigger(t.id)!.priceX18, x(910), "the old edit does not come back");
    const e = await breakout(r, { triggerPriceX18: x(1100) });
    await assert.rejects(edit(r, e.id, { amountX18: 0n, triggerPriceX18: x(1110) }), code("BAD_INTENT"));
    const other = await import("viem/accounts"),
      w = other.privateKeyToAccount(other.generatePrivateKey());
    const f = await r.signed(
      "TriggerEdit",
      {
        id: t.id,
        triggerPriceX18: x(900),
        trailBps: 0,
        trailX18: 0n,
        amountX18: 0n,
        shareBps: 0,
        limitPriceX18: 0n,
        slippageBps: 30,
        expiration: BigInt(sec(r) + DAY),
      },
      w,
    );
    await assert.rejects(r.triggers.edit(f.message, f.signature), code("BAD_SIGNATURE"));
  });
});

describe("reverse, close all, cancel all", () => {
  it("one order turns the position round, once", async () => {
    const r = await ready();
    await hold(r, 10);
    const g = await r.signed("ReverseIntent", { productId: 2, slippageBps: 10 });
    for (let i = 0; i < 2; i++) assert.ok((await r.service.submitReverse(g.message, g.signature)).accepted);
    assert.equal(r.nado.position, x(-10));
    assert.equal(r.nado.executes.length, 1);
  });
  it("is a new position for the rules: not while only reductions are allowed, not without a position", async () => {
    const r = await ready();
    await assert.rejects(reverse(r), code("NO_POSITION"));
    await hold(r, 10);
    r.db.run("UPDATE vaults SET foreign_flag=1");
    const a = await reverse(r);
    assert.ok(!a.accepted);
    assert.ok(a.decision.violations.some((q) => q.code === "REDUCE_ONLY_MODE"));
    assert.equal(r.nado.position, x(10));
    await assert.rejects(reverse(r, { slippageBps: 31 }), code("BAD_INTENT"));
  });
  it("close all: every position once, with its orders if asked", async () => {
    const r = await ready();
    await hold(r, 10);
    await gtc(r);
    const { g, results } = await closeAll(r, { cancelOrders: true });
    assert.equal(results.length, 1);
    assert.ok(results[0]!.order?.reduceOnly);
    assert.equal(r.nado.position, 0n);
    assert.equal(r.nado.orders.length, 0);
    assert.equal(r.db.liveStanding().length, 0);
    const n = r.nado.executes.length,
      again = await r.service.submitCloseAll(g.message, g.signature);
    assert.equal(again[0]!.order!.digest, results[0]!.order!.digest);
    assert.equal(r.nado.executes.length, n);
    await calm(r);
    assert.deepEqual((await closeAll(r)).results, []);
  });
  it("close all obeys a halt and the budgets", async () => {
    const r = await ready();
    await hold(r, 10);
    r.db.run("UPDATE vaults SET admin_halt=1");
    const { results } = await closeAll(r);
    assert.ok(results[0]!.decision && !results[0]!.order);
    assert.equal(r.nado.position, x(10));
  });
  it("cancel all of one market leaves the others; stops only when asked", async () => {
    const r = await ready();
    await hold(r, 5);
    const t = await cond(r);
    await gtc(r);
    assert.deepEqual(await cancelAll(r, { productId: 4 }), []);
    assert.equal(r.nado.orders.length, 1);
    r.advance(11_000);
    assert.equal((await cancelAll(r, { productId: 2 })).length, 2);
    assert.equal(r.nado.orders.length, 0);
    assert.equal(st(r, t)[0], "armed");
    r.advance(11_000);
    await cancelAll(r, { triggers: true });
    assert.equal(st(r, t)[0], "cancelled");
  });
});

describe("ladder", () => {
  it("evenly spaced, adds up, one signature, once", async () => {
    const r = await ready(),
      { g, res } = await ladder(r);
    assert.ok(res.accepted);
    assert.equal(res.orders.length, 10);
    assert.equal(
      res.orders.reduce((t, o) => t + o.amountX18, 0n),
      x(20),
    );
    assert.deepEqual([res.orders[0]!.priceX18, res.orders[9]!.priceX18], [x(999), x(990)]);
    assert.equal(r.nado.orders.length, 10);
    const again = await r.service.submitLadder(g.message, g.signature);
    assert.ok(again.accepted);
    assert.deepEqual(
      again.orders.map((o) => o.digest),
      res.orders.map((o) => o.digest),
    );
    assert.equal(r.nado.orders.length, 10);
    assert.equal(r.db.attemptsSince(VAULT, r.service.now() - 60_000), 10, "counts as ten");
  });
  it("sizes grow or shrink towards the end price", async () => {
    const r = await ready(),
      a = await ladder(r, { sizing: 1, count: 4, amountX18: x(10) });
    assert.ok(a.res.accepted);
    assert.deepEqual(
      a.res.orders.map((o) => o.amountX18),
      [x(1), x(2), x(3), x(4)],
    );
    const b = await ladder(r, {
      sizing: 2,
      count: 4,
      amountX18: x(10),
      fromPriceX18: x(980),
      toPriceX18: x(970),
    });
    assert.ok(b.res.accepted);
    assert.deepEqual(
      b.res.orders.map((o) => o.amountX18),
      [x(4), x(3), x(2), x(1)],
    );
  });
  it("all together must pass: rungs that would pass one by one are refused as a whole", async () => {
    const r = await ready(),
      one = await gtc(r, 995, 10, { expiration: BigInt(sec(r) + 600) });
    assert.ok(one);
    await cancelAll(r);
    r.nado.executes = [];
    const { g, res } = await ladder(r, { count: 10, amountX18: x(100) });
    assert.ok(!res.accepted);
    assert.ok(res.decision.violations.some((q) => q.code === "LEVERAGE"));
    assert.equal(r.nado.executes.length, 0);
    const again = await r.service.submitLadder(g.message, g.signature);
    assert.ok(!again.accepted);
  });
  it("counts towards the open orders and the order rate", async () => {
    const r = await ready();
    r.cfg.limits.maxOpenOrders = 5;
    const { res } = await ladder(r);
    assert.ok(!res.accepted);
    assert.ok(res.decision.violations.some((q) => q.code === "OPEN_ORDER_COUNT"));
    const q = await ready();
    q.cfg.limits.ordersPerMinute = 9;
    await assert.rejects(ladder(q), code("RATE_LIMITED"));
  });
  it("long ones stand, each by itself; one that Nado refuses does not stop the others", async () => {
    const r = await ready();
    r.nado.next = "refuse";
    const { res } = await ladder(r, { expiration: BigInt(sec(r) + 5 * DAY) });
    assert.ok(res.accepted);
    assert.equal(res.orders.filter((o) => o.status === "failed").length, 1);
    assert.equal(r.nado.orders.length, 9);
    assert.equal(r.db.liveStanding(VAULT).length, 9);
    await live(r, 56 * 60_000);
    await live(r, 31_000, 3);
    assert.equal(r.nado.orders.length, 9);
  });
  it("steps smaller than the market's are refused", async () => {
    const r = await ready();
    await assert.rejects(ladder(r, { fromPriceX18: x(990.01), toPriceX18: x(990) }), code("BAD_INTENT"));
  });
});

describe("over HTTP and over an old database", () => {
  it("every new path answers, and /config has the types to sign", async () => {
    const r = await ready();
    await hold(r, 10);
    const server = r.api.server();
    await new Promise<void>((z) => server.listen(0, "127.0.0.1", () => z()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const text = (o: unknown) =>
        JSON.stringify(o, (_, y: unknown) => (typeof y === "bigint" ? y.toString() : y)),
      post = async (path: string, key: string, g: { message: unknown; signature: Hex }) => {
        room(r);
        const a = await fetch(`${base}/vaults/${VAULT}/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: text({ [key]: g.message, signature: g.signature }),
        });
        return { status: a.status, body: (await a.json()) as any };
      };
    try {
      const l = await post(
        "ladders",
        "ladder",
        await r.signed("LadderIntent", {
          productId: 2,
          isBuy: true,
          fromPriceX18: x(995),
          toPriceX18: x(990),
          count: 3,
          amountX18: x(3),
          sizing: 0,
          orderType: 0,
          expiration: BigInt(sec(r) + DAY),
        }),
      );
      assert.equal(l.status, 200, text(l.body));
      assert.equal(l.body.failed, 0);
      assert.ok(l.body.orders[0].standingId);
      const s = (await (await fetch(`${base}/vaults/${VAULT}/standing`)).json()) as any;
      assert.equal(s.standing.length, 3);
      assert.equal(s.standing[0].filledX18, "0");
      const t = await post(
        "triggers",
        "conditional",
        await r.signed("ConditionalIntent", {
          productId: 2,
          isBuy: false,
          reduceOnly: true,
          triggerPriceX18: 0n,
          triggerAbove: false,
          trailBps: 200,
          trailX18: 0n,
          amountX18: 0n,
          shareBps: 0,
          limitPriceX18: 0n,
          slippageBps: 30,
          attachedTo: NOTHING,
          expiration: BigInt(sec(r) + DAY),
        }),
      );
      assert.equal(t.status, 200, text(t.body));
      assert.equal(t.body.trailBps, 200);
      const e = await post(
        "triggers/edit",
        "edit",
        await r.signed("TriggerEdit", {
          id: t.body.id,
          triggerPriceX18: x(900),
          trailBps: 0,
          trailX18: 0n,
          amountX18: 0n,
          shareBps: 0,
          limitPriceX18: 0n,
          slippageBps: 30,
          expiration: BigInt(sec(r) + DAY),
        }),
      );
      assert.equal(e.status, 200, text(e.body));
      assert.equal(e.body.triggerPriceX18, x(900).toString());
      assert.equal(
        (
          await post(
            "cancels",
            "cancelAll",
            await r.signed("CancelAllIntent", { productId: 2, triggers: true }),
          )
        ).body.cancelled.length,
        7,
      );
      await calm(r);
      assert.equal(
        (
          await post(
            "reverses",
            "reverse",
            await r.signed("ReverseIntent", { productId: 2, slippageBps: 10 }),
          )
        ).body.accepted,
        true,
      );
      await calm(r);
      const c = await post(
        "closes",
        "closeAll",
        await r.signed("CloseAllIntent", { slippageBps: 10, cancelOrders: true }),
      );
      assert.equal(c.body.results[0].accepted, true, text(c.body));
      assert.equal(r.nado.position, 0n);
      const cfg = (await (await fetch(`${base}/config`)).json()) as any;
      for (const k of [
        "ConditionalIntent",
        "TriggerEdit",
        "ReverseIntent",
        "CloseAllIntent",
        "CancelAllIntent",
        "LadderIntent",
      ] as const)
        assert.ok(cfg.types[k], k);
      assert.equal(cfg.limits.maxStandingSec, 30 * DAY);
      assert.ok(messageData);
    } finally {
      server.close();
    }
  });
  it("a database from before gets the new columns; its stops and orders go on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-")),
      path = join(dir, "a.db"),
      a = await ready({ dbPath: path });
    await hold(a, 10);
    await cond(a);
    a.db.close();
    const raw = new DatabaseSync(path);
    raw.exec(
      "DROP INDEX IF EXISTS orders_standing; ALTER TABLE orders DROP COLUMN standing; ALTER TABLE triggers DROP COLUMN opts; DROP TABLE standing",
    );
    raw.close();
    new Db(path).close();
    const b = rig({ dbPath: path, nado: a.nado, chain: a.chain, trader: a.trader });
    b.advance(120_000);
    await b.tick();
    assert.equal(b.db.liveTriggers(VAULT)[0]!.reduceOnly, true);
    b.nado.oracle = x(949);
    await watch(b, 3);
    assert.equal(abs(b.nado.position), 0n);
    b.db.close();
    rmSync(dir, { recursive: true });
  });
});
