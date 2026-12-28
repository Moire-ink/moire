/**
 * Races: what was read before something was awaited must not undo what has been decided meanwhile. One test
 * for each place where it could.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ApiError } from "../src/errors.ts";
import { setLogSink } from "../src/log.ts";
import {
  adminActionData,
  cancelIntentData,
  NOTHING,
  xLinkData,
  type AdminAction,
  type ConditionalIntent,
} from "../src/messages.ts";
import { parseTweetUrl } from "../src/public-apis.ts";
import { free, rig, VAULT, type Rig } from "./fake.ts";
import { x } from "./helpers.ts";

before(() => setLogSink(() => undefined));
const sec = (r: Rig) => BigInt(Math.floor(r.service.now() / 1000));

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
      (r.client.budget as unknown as { log: unknown[] }).log = [];
      r.service.cache.get(VAULT)!.checkedMs = r.service.now();
      if (n % 5 === 0) await r.tick();
      await r.triggers.tick();
      await r.triggers.idle();
    }
  };
  return { r, seconds };
};

const intent = (r: Rig, over: Partial<ConditionalIntent> = {}) =>
  r.signed("ConditionalIntent", {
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
    expiration: sec(r) + 80_000n,
    ...over,
  } as never);

const cond = async (r: Rig, over: Partial<ConditionalIntent> = {}) => {
  const g = await intent(r, over);
  return r.triggers.armConditional(g.message as never, g.signature);
};

const entry = {
  isBuy: true,
  reduceOnly: false,
  triggerPriceX18: x(1010),
  triggerAbove: true,
  amountX18: x(5),
} as const;

const buy = async (r: Rig, size: number, over: object = {}) => {
  const a = await r.submit({ amountX18: x(size), ...over });
  assert.ok(a.accepted, JSON.stringify(a.accepted ? 0 : a.decision.violations));
  return a.order;
};

const rest = (r: Rig, size: number, price: number, ttl = 3000n) =>
  buy(r, size, { orderType: 0, priceX18: x(price), expiration: sec(r) + ttl });

let nn = 1n << 44n;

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
    expiration: sec(r) + 80_000n,
    ...over,
  } as never);
  return r.triggers.edit(g.message as never, g.signature);
};

const resume = async (r: Rig) => {
  const a: AdminAction = {
    action: "resume_vault",
    vault: VAULT,
    reason: "looked at",
    nonce: ++nn,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 60),
  };
  await r.service.admin(a, await r.chain.ownerKey.signTypedData(adminActionData(57073, r.cfg.factory, a)));
};

/** Runs `f` once, when `on[name]` has its answer and before its caller sees it. */
const after = (on: object, name: string, f: () => unknown): void => {
  const o = on as Record<string, (...a: unknown[]) => Promise<unknown>>,
    real = o[name]!.bind(on);
  let done = false;
  o[name] = async (...a) => {
    const z = await real(...a);
    if (!done) {
      done = true;
      await f();
    }
    return z;
  };
};

/** The same, before Nado hears the question. */
const ahead = (on: object, name: string, f: () => unknown): void => {
  const o = on as Record<string, (...a: unknown[]) => Promise<unknown>>,
    real = o[name]!.bind(on);
  let done = false;
  o[name] = async (...a) => {
    if (!done) {
      done = true;
      await f();
    }
    return real(...a);
  };
};

describe("a stop entry that is taken back while its order is on its way", () => {
  for (const [name, limit, ttl] of [
    ["an ordinary order", 1012, 1800n],
    ["a standing order", 1012, 80_000n],
  ] as const)
    for (const lost of [false, true])
      it(`${name}${lost ? ", and Nado does not answer the first cancel" : ""}`, async () => {
        const { r, seconds } = await world();
        r.nado.realBook = true;
        const s = await cond(r, {
          ...entry,
          limitPriceX18: x(limit),
          triggerPriceX18: x(1005),
          expiration: sec(r) + ttl,
        });
        let ack: Hex[] = [];
        // Not awaited: that of a standing order waits for the vault, which waits for this answer.
        after(r.client, "placeOrder", async () => {
          let is = false;
          void cancel(r, s.id).then((a) => {
            ack = a;
            is = true;
          });
          for (let i = 0; i < 20 && !is && r.db.trigger(s.id)!.status !== "cancelled"; i++)
            await new Promise((z) => setTimeout(z, 5));
          if (lost)
            ahead(r.client, "cancelOrders", () => {
              throw new Error("socket hang up");
            });
        });
        r.nado.oracle = x(1006);
        await seconds(1);
        await new Promise((z) => setTimeout(z, 50));
        if (!lost) assert.ok(ack.includes(s.id));
        const t = r.db.trigger(s.id)!,
          o = r.db.ordersOfTrigger(s.id);
        assert.equal(o.length, 1);
        assert.equal(t.status, "cancelled");
        if (ttl > 3600n) {
          assert.equal(t.standingId, o[0]!.standingId);
          assert.equal(r.db.standing(t.standingId!)!.status, "cancelled");
        }
        if (lost) await seconds(5);
        assert.equal(r.nado.orders.length, 0, "nothing rests at Nado");
        await seconds(60);
        assert.equal(r.db.ordersOfTrigger(s.id).length, 1);
        assert.equal(r.nado.position, 0n);
        assert.equal(r.db.trigger(s.id)!.status, "cancelled");
        assert.equal(r.db.liveOrders(VAULT).length, 0);
      });
  it("it is taken back while the order is signed: nothing is sent", async () => {
    const { r, seconds } = await world(),
      s = await cond(r, entry);
    let sent = 0;
    const real = r.client.placeOrder.bind(r.client);
    (r.client as unknown as { placeOrder: unknown }).placeOrder = (...a: Parameters<typeof real>) => {
      sent++;
      return real(...a);
    };
    const add = r.db.addOrder;
    r.db.addOrder = (o) => {
      add(o);
      r.triggers.cancel(VAULT, [s.id], "cancelled by the trader");
    };
    r.nado.oracle = x(1011);
    await seconds(5);
    assert.equal(sent, 0);
    assert.equal(r.nado.position, 0n);
    assert.equal(r.db.trigger(s.id)!.status, "cancelled");
    assert.equal(r.db.ordersOfTrigger(s.id)[0]!.status, "failed");
  });
  it("the relay stopped before it could take the order back: it does so after the start", async () => {
    const { r, seconds } = await world();
    r.nado.realBook = true;
    const s = await cond(r, {
      ...entry,
      limitPriceX18: x(1012),
      triggerPriceX18: x(1005),
      expiration: sec(r) + 1800n,
    });
    r.nado.oracle = x(1006);
    await seconds(1);
    assert.equal(r.nado.orders.length, 1);
    r.db.run("UPDATE triggers SET status='cancelled' WHERE id=?", s.id);
    await seconds(2);
    assert.equal(r.nado.orders.length, 0);
  });
});

describe("a stop", () => {
  it("cancelled while its entry's order is being cancelled leaves its own state alone", async () => {
    const { r, seconds } = await world(),
      e = await rest(r, 10, 990);
    await seconds(2);
    const s = await cond(r, { attachedTo: e.digest }),
      o = r.nado.orders[0]!;
    o.unfilled_amount = x(6).toString();
    r.nado.fill(o.digest, x(4), x(990));
    await seconds(6);
    after(r.client, "cancelOrders", () => cancel(r, s.id));
    r.nado.oracle = x(984);
    await seconds(10);
    assert.equal(r.db.trigger(s.id)!.status, "cancelled");
    assert.equal(r.nado.position, x(4));
  });
  it("cancelled before it is judged does not take its entry off the book", async () => {
    const { r, seconds } = await world(),
      e = await rest(r, 10, 970);
    await seconds(2);
    const s = await cond(r, { attachedTo: e.digest }),
      o = r.nado.orders[0]!;
    o.unfilled_amount = x(6).toString();
    r.nado.fill(o.digest, x(4), x(970));
    await seconds(6);
    after(r.service, "look", () => cancel(r, s.id));
    r.nado.oracle = x(984);
    await seconds(10);
    assert.equal(r.nado.orders.length, 1);
    assert.equal(r.nado.position, x(4));
  });
  it("edited while the relay looks for the position: one that trails, moved further away", async () => {
    const { r, seconds } = await world();
    await rest(r, 10, 970);
    const s = await cond(r, { trailBps: 100, triggerPriceX18: 0n });
    await seconds(1);
    r.nado.oracle = x(989);
    const o = r.nado.orders[0]!;
    r.nado.orders = [];
    r.nado.fill(o.digest, x(10), x(970));
    let to: unknown;
    after(r.service, "look", async () => {
      to = await edit(r, s.id, { trailBps: 300, triggerPriceX18: 0n });
    });
    await seconds(3);
    assert.ok(to);
    assert.equal(r.nado.position, x(10));
    assert.equal(r.db.trigger(s.id)!.status, "armed");
    r.nado.oracle = x(969);
    await seconds(4);
    assert.equal(r.nado.position, 0n);
  });
  it("whose price has gone back while the relay looked for the position does not fire", async () => {
    const { r, seconds } = await world();
    await rest(r, 10, 970);
    const s = await cond(r);
    await seconds(1);
    const o = r.nado.orders[0]!;
    r.nado.orders = [];
    r.nado.fill(o.digest, x(10), x(970));
    r.nado.oracle = x(984);
    ahead(r.service, "look", () => {
      r.nado.oracle = x(1000);
      (r.service.market as unknown as { cache?: Map<unknown, unknown> }).cache?.clear?.();
      r.advance(3000);
    });
    await seconds(1);
    assert.equal(r.nado.position, x(10));
    assert.equal(r.db.trigger(s.id)!.status, "armed");
  });
  it("for the whole position that has closed it: no word about the entry when another stop watches over that", async () => {
    const { r, seconds } = await world();
    await buy(r, 10);
    const e = await rest(r, 5, 970);
    await seconds(8);
    const s = await cond(r),
      other = await cond(r, { attachedTo: e.digest, triggerPriceX18: x(960) });
    r.nado.oracle = x(984);
    await seconds(10);
    assert.deepEqual([r.db.trigger(s.id)!.status, r.db.trigger(s.id)!.reason], ["done", null]);
    assert.equal(r.db.trigger(other.id)!.status, "armed");
  });
  it("that has closed nothing, as the position was closed by hand first, waits for the resting entry", async () => {
    const { r, seconds } = await world();
    await buy(r, 10);
    const e = await rest(r, 5, 970);
    await seconds(8);
    const s = await cond(r);
    const g = await r.signed("CloseIntent", { productId: 2, amountX18: 0n, slippageBps: 10 });
    assert.ok((await r.service.submitClose(g.message, g.signature)).accepted);
    r.nado.oracle = x(984);
    await seconds(20);
    assert.equal(r.db.trigger(s.id)!.status, "armed");
    const o = r.nado.orders.find((y) => y.digest === e.digest)!;
    r.nado.orders = [];
    r.nado.fill(o.digest, x(5), x(970));
    await seconds(10);
    assert.equal(r.nado.position, 0n);
    assert.equal(r.db.trigger(s.id)!.status, "done");
  });
});

describe("two entries leave the book together", () => {
  const two = async (lag: number, part: number) => {
    const { r, seconds } = await world(),
      l = r.cfg.limits;
    l.costBudget24hBps = l.costBudget7dBps = l.costBudget30dBps = 9000;
    // Entries the archive has not confirmed hold their part of the budget.
    await buy(r, 10);
    await seconds(15);
    const at = sec(r) + 70n,
      es = [
        await buy(r, 8, { orderType: 0, priceX18: x(995), expiration: at }),
        await buy(r, 8, { orderType: 0, priceX18: x(994), expiration: at }),
      ],
      ss = [];
    for (const e of es) ss.push(await cond(r, { attachedTo: e.digest }));
    await seconds(66);
    r.nado.archiveLagMs = lag;
    for (const e of es) r.nado.fill(e.digest, x(part), e.priceX18);
    r.nado.orders = [];
    return { r, seconds, es, ss };
  };
  const took = (r: Rig, id: Hex) =>
    Number(r.db.ordersOfTrigger(id).reduce((n, o) => n + r.service.heard(o), 0n) / 10n ** 18n);
  it("both traded in full, and the archive is an hour late: the position tells", async () => {
    const { r, seconds, ss } = await two(3_600_000, 8);
    r.nado.oracle = x(984);
    let k = 0;
    for (; k < 30 && r.nado.position > x(10); k++) await seconds(1);
    assert.ok(k <= 9, `${k} s`);
    await seconds(5);
    assert.deepEqual(
      ss.map((s) => took(r, s.id)),
      [8, 8],
    );
    assert.equal(r.nado.position, x(10));
  });
  it("in part, the archive an hour late: nothing is closed that may belong to the older position, and the alert is raised", async () => {
    const { r, seconds, ss } = await two(3_600_000, 2);
    r.nado.oracle = x(984);
    await seconds(30);
    const code = () => r.db.alerts(VAULT, 50).filter((a) => a.code === "STOP_WAITS_FOR_FILLS").length;
    assert.equal(code(), 0);
    await seconds(50);
    assert.equal(code(), 1);
    assert.equal(r.nado.position, x(14));
    r.nado.archiveLagMs = 1000;
    await seconds(40);
    assert.deepEqual(
      ss.map((s) => took(r, s.id)),
      [2, 2],
    );
    assert.equal(r.nado.position, x(10));
    assert.ok(ss.every((s) => r.db.trigger(s.id)!.status === "done"));
  });
  it("in part, the archive 3 s late: closed within seconds, not at the keeper's next pass but one", async () => {
    const { r, seconds } = await two(3000, 2);
    r.nado.oracle = x(984);
    let k = 0;
    for (; k < 60 && r.nado.position > x(10); k++) await seconds(1);
    assert.ok(k <= 8, `${k} s`);
    assert.equal(r.nado.position, x(10));
  });
});

describe("the owner clears the flags while the relay reads", () => {
  it("the trades it is storing were seen by the owner", async () => {
    const { r } = await world();
    r.nado.fill("0xabc", x(1), x(1000));
    r.advance(10_000);
    after(r.client, "matches", () => {
      r.advance(1000);
      return resume(r);
    });
    await r.service.ingestFills(r.service.vault(VAULT));
    assert.equal(r.service.vault(VAULT).foreignFlag, false);
  });
  it("without that they raise the flag", async () => {
    const { r } = await world();
    r.nado.fill("0xabc", x(1), x(1000));
    r.advance(10_000);
    await r.service.ingestFills(r.service.vault(VAULT));
    assert.equal(r.service.vault(VAULT).foreignFlag, true);
  });
  for (const cleared of [true, false])
    it(`losses to one counterparty${cleared ? " that the owner has just looked at do not halt again" : " do halt"}`, async () => {
      const { r } = await world(),
        v = r.service.vault(VAULT);
      for (let i = 0; i < 12; i++)
        r.db.addFill(VAULT, {
          idx: 500 + i,
          digest: `0x${i}`,
          counterparty: r.chain.ownerKey.address.toLowerCase(),
          productId: 2,
          time: Number(sec(r)) - 100 + i,
          baseX18: x(1),
          quoteX18: x(-1100),
          feeX18: 0n,
          notionalX18: x(1000),
          costX18: x(400),
          isTaker: true,
          refX18: x(1000),
        } as never);
      if (cleared)
        after(r.service.market, "refreshShares", () => {
          r.advance(1000);
          return resume(r);
        });
      await r.service.detect(v, x(20_000));
      assert.equal(r.service.vault(VAULT).cpFlag, !cleared);
    });
});

describe("orders and links", () => {
  it("an order that was cancelled before the answer to it arrived is not open again", async () => {
    const { r } = await world();
    let digest: Hex | undefined;
    after(r.client, "placeOrder", async () => {
      digest = r.db.liveOrders(VAULT)[0]!.digest;
      await r.service.cancel(r.service.vault(VAULT), [digest]);
    });
    const a = await r.submit({ amountX18: x(2), orderType: 0, priceX18: x(990), expiration: sec(r) + 600n });
    assert.ok(a.accepted);
    assert.ok(digest);
    assert.equal(r.db.order(digest)!.status, "cancelled");
    assert.equal(r.nado.orders.length, 0);
  });
  it("a standing order that has ended stays as it ended", async () => {
    const { r } = await world(),
      o = await rest(r, 2, 990, 80_000n),
      id = o.standingId!;
    r.standing.end([r.db.standing(id)!], "cancelled by the trader");
    r.db.patchStanding(id, { status: "live", reason: null });
    r.db.patchStanding(id, { status: "waiting", digest: null });
    assert.deepEqual(
      [r.db.standing(id)!.status, r.db.standing(id)!.reason],
      ["cancelled", "cancelled by the trader"],
    );
  });
  it("a trader whose first vault appears while X is asked cannot change the name any more", async () => {
    const r = rig(),
      t = privateKeyToAccount(generatePrivateKey()),
      a = t.address.toLowerCase() as Address,
      link = async (h: string) => {
        const c = r.traders.challenge(a, h),
          url = r.web.post(h, c.tweetText);
        await r.traders.linkX(
          c.message,
          await t.signTypedData(xLinkData(57073, r.cfg.factory, c.message)),
          parseTweetUrl(url)!,
          free,
        );
      };
    await link("first_name");
    r.advance(20_000);
    after((r.traders as unknown as { apis: object }).apis, "tweet", () =>
      r.service.registerVault({
        address: "0x00000000000000000000000000000000000000a7",
        trader: a,
        tradingKey: r.keys.trading(57073, r.cfg.factory, a, 0).address.toLowerCase() as Address,
        setupKey: r.keys.setup(57073, r.cfg.factory, a, 0).address.toLowerCase() as Address,
        block: 9,
        time: Number(sec(r)),
      }),
    );
    await assert.rejects(
      link("other_name"),
      (e: unknown) => e instanceof ApiError && e.code === "X_LINKED_TO_VAULT",
    );
    assert.equal(r.db.xLink(a)!.handle, "first_name");
  });
});
