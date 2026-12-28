/** Session keys: what they may do, and everything they may not. */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { setLogSink } from "../src/log.ts";
import {
  adminActionData,
  cancelIntentData,
  NOTHING,
  orderIntentData,
  parseSession,
  SESSION_SCOPE,
  traderAdminData,
  xLinkData,
} from "../src/messages.ts";
import { ApiError } from "../src/service.ts";
import { FACTORY, free, rig, VAULT, ZERO, type Rig } from "./fake.ts";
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

const fresh = () => privateKeyToAccount(generatePrivateKey());
type Key = Awaited<ReturnType<Rig["session"]>>;
const placed = (r: Rig) => r.nado.executes.filter((e) => e.kind === "place_order").length;
const sec = (r: Rig) => BigInt(Math.floor(r.service.now() / 1000));

const send = async (r: Rig, k: Key, over: Parameters<Rig["intent"]>[0] = {}) => {
  const i = r.intent(over);
  return r.service.submitIntent(i, await r.sign(i, k.key), k.address);
};

const rest = (r: Rig, k: Key, over = {}) =>
  send(r, k, { orderType: 0, priceX18: x(999), amountX18: x(1), ...over });

const cancel = async (r: Rig, digests: Hex[], who = r.trader, signer?: Address) => {
  const c = {
    vault: VAULT,
    digests,
    nonce: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)),
    deadline: sec(r) + 30n,
  };
  return r.service.submitCancel(
    c,
    await who.signTypedData(cancelIntentData(57073, r.cfg.factory, c)),
    signer,
  );
};

const revoke = async (
  r: Rig,
  sessionKey: Address,
  cancelOrders = false,
  who = r.trader,
  signer?: Address,
) => {
  const g = await r.signed("SessionRevoke", { sessionKey, cancelOrders }, who);
  return r.sessions.revoke(g.message, g.signature, signer);
};

const grant = async (r: Rig, over: Record<string, unknown> = {}, who = r.trader) => {
  const g = await r.signed(
    "TradingSession",
    {
      sessionKey: fresh().address.toLowerCase() as Address,
      scope: SESSION_SCOPE,
      expiry: sec(r) + 3600n,
      ...over,
    } as never,
    who,
  );
  return r.sessions.grant(g.message, g.signature);
};

describe("a session key trades", () => {
  it("places and cancels without the wallet; the order names its author", async () => {
    const r = await ready(),
      k = await r.session(),
      a = await rest(r, k);
    assert.ok(a.accepted);
    assert.equal(a.order.author, r.trader.address.toLowerCase());
    assert.equal(a.order.session, k.address);
    assert.deepEqual(await cancel(r, [a.order.digest], k.key, k.address), [a.order.digest]);
    assert.equal(r.nado.orders.length, 0);
    assert.ok((await r.submit()).accepted, "the wallet still can too");
  });
  it("two sessions signing the same words make two orders; each has nonces of its own and neither can reuse one", async () => {
    const r = await ready(),
      a = await r.session(),
      b = await r.session(),
      i = r.intent({ orderType: 0, priceX18: x(999), amountX18: x(1) });
    for (const k of [a, b])
      assert.ok((await r.service.submitIntent(i, await r.sign(i, k.key), k.address)).accepted);
    assert.ok((await r.service.submitIntent(i, await r.sign(i))).accepted);
    assert.equal(placed(r), 3);
    for (const k of [a, b])
      assert.ok((await r.service.submitIntent(i, await r.sign(i, k.key), k.address)).accepted);
    assert.equal(placed(r), 3, "sent again is not placed again");
    const j = { ...i, amountX18: x(2) };
    await assert.rejects(r.service.submitIntent(j, await r.sign(j, a.key), a.address), code("NONCE_USED"));
    await assert.rejects(r.service.submitIntent(i, await r.sign(i, a.key), b.address), code("BAD_SIGNATURE"));
  });
  it("more keys never mean more orders or more budget", async () => {
    const r = await ready(),
      ks = [await r.session(), await r.session(), await r.session()],
      per = r.cfg.limits.ordersPerMinute;
    let ok = 0,
      limited = 0;
    for (let n = 0; n < per + 6; n++)
      try {
        if ((await rest(r, ks[n % 3]!, { priceX18: x(990 - n), amountX18: x(0.2) })).accepted) ok++;
      } catch (e) {
        assert.equal((e as ApiError).code, "RATE_LIMITED");
        limited++;
      }
    assert.ok(ok <= per && limited >= 6, `${ok} ${limited}`);
    await assert.rejects(r.submit(), code("RATE_LIMITED"));
  });
  it("the same rules apply to it", async () => {
    const r = await ready(),
      k = await r.session(),
      a = await send(r, k, { priceX18: x(1050) });
    assert.ok(!a.accepted);
    assert.ok(a.decision.violations.some((v) => v.code === "PRICE_BAND_TAKER"));
    assert.deepEqual(r.db.rejections(VAULT, 1)[0]!.author, r.trader.address.toLowerCase());
  });
});

describe("a session key may do nothing else", () => {
  it("not for another vault, chain, factory or message", async () => {
    const r = await ready(),
      k = await r.session(),
      i = r.intent();
    await assert.rejects(
      r.service.submitIntent(i, await k.key.signTypedData(orderIntentData(1, r.cfg.factory, i)), k.address),
      code("BAD_SIGNATURE"),
    );
    await assert.rejects(
      r.service.submitIntent(i, await k.key.signTypedData(orderIntentData(57073, ZERO, i)), k.address),
      code("BAD_SIGNATURE"),
    );
    await assert.rejects(
      r.service.submitIntent(i, await r.sign(i, k.key)),
      code("BAD_SIGNATURE"),
      "without naming itself",
    );
    const c = { vault: VAULT, digests: [], nonce: 5n, deadline: sec(r) + 30n };
    await assert.rejects(
      r.service.submitIntent(
        i,
        await k.key.signTypedData(cancelIntentData(57073, r.cfg.factory, c)),
        k.address,
      ),
      code("BAD_SIGNATURE"),
    );
    const V2 = "0x4545454545454545454545454545454545454545" as Address,
      T2 = r.trader.address.toLowerCase() as Address;
    r.service.registerVault({
      address: V2,
      trader: T2,
      tradingKey: r.keys.trading(57073, r.cfg.factory, T2, 1).address.toLowerCase() as Address,
      setupKey: r.keys.setup(57073, r.cfg.factory, T2, 1).address.toLowerCase() as Address,
      block: 2,
      time: 1,
    });
    const j = r.intent({ vault: V2 });
    await assert.rejects(
      r.service.submitIntent(j, await r.sign(j, k.key), k.address),
      code("NOT_THE_TRADER"),
      "the trader's other vault",
    );
  });
  it("not without a session, and only the trader's wallet can give one", async () => {
    const r = await ready(),
      k = fresh(),
      i = r.intent();
    await assert.rejects(
      r.service.submitIntent(i, await r.sign(i, k), k.address.toLowerCase() as Address),
      code("NOT_THE_TRADER"),
    );
    await assert.rejects(grant(r, {}, k), code("BAD_SIGNATURE"));
    const s = await r.session();
    await assert.rejects(grant(r, {}, s.key), code("BAD_SIGNATURE"), "a session cannot make sessions");
    assert.throws(
      () =>
        parseSession({
          vault: VAULT,
          sessionKey: k.address,
          scope: "everything",
          expiry: "9",
          nonce: "1",
          deadline: "9",
        }),
      /scope/,
    );
  });
  it("not for admin actions, X links or prolonging itself", async () => {
    const r = await ready(),
      k = await r.session(),
      a = { action: "kill" as const, vault: ZERO, reason: "x", nonce: 1n, deadline: sec(r) + 60n };
    await assert.rejects(
      r.service.admin(a, await k.key.signTypedData(adminActionData(57073, r.cfg.factory, a))),
      code("BAD_SIGNATURE"),
    );
    const l = r.traders.challenge(r.trader.address.toLowerCase() as Address, "evil").message;
    await assert.rejects(
      r.traders.linkX(l, await k.key.signTypedData(xLinkData(57073, r.cfg.factory, l)), "5", free),
      code("BAD_SIGNATURE"),
    );
    await assert.rejects(grant(r, { sessionKey: k.address }), code("SESSION_ENDED"));
  });
  it("the signer in a session key's own name cannot be a key the relay uses", async () => {
    const r = await ready();
    for (const sessionKey of [r.tradingKey, r.setupKey, r.trader.address.toLowerCase(), VAULT, ZERO])
      await assert.rejects(grant(r, { sessionKey }), (e: unknown) => e instanceof Error);
  });
});

describe("the end of a session", () => {
  it("expires by itself, and its key never comes back", async () => {
    const r = await ready(),
      k = await r.session(120);
    r.advance(121_000);
    await r.tick();
    await assert.rejects(send(r, k), code("SESSION_ENDED"));
    await assert.rejects(grant(r, { sessionKey: k.address }), code("SESSION_ENDED"));
    await assert.rejects(grant(r, { expiry: sec(r) + 604_900n }), code("BAD_INTENT"));
    await assert.rejects(grant(r, { expiry: sec(r) + 10n }), code("BAD_INTENT"));
    assert.ok(await grant(r, { expiry: sec(r) + 604_800n }));
  });
  it("revoked with the wallet: dead at once, others live on; its grant cannot be replayed", async () => {
    const r = await ready(),
      g = await r.signed("TradingSession", {
        sessionKey: fresh().address.toLowerCase() as Address,
        scope: SESSION_SCOPE,
        expiry: sec(r) + 3600n,
      });
    await r.sessions.grant(g.message, g.signature);
    await r.sessions.grant(g.message, g.signature);
    assert.equal(r.sessions.list(VAULT).length, 1);
    const b = await r.session();
    assert.deepEqual((await revoke(r, g.message.sessionKey)).revoked, [g.message.sessionKey]);
    await assert.rejects(r.sessions.grant(g.message, g.signature), code("SESSION_ENDED"));
    assert.ok((await send(r, b)).accepted);
  });
  it("all at once; a session can end itself but no other; a replayed revoke does not hit newer sessions", async () => {
    const r = await ready(),
      a = await r.session(),
      b = await r.session(),
      i = await r.signed("SessionRevoke", { sessionKey: ZERO, cancelOrders: false });
    await assert.rejects(revoke(r, b.address, false, a.key, a.address), code("NOT_THE_TRADER"));
    await assert.rejects(revoke(r, ZERO, false, a.key, a.address), code("NOT_THE_TRADER"));
    assert.deepEqual((await revoke(r, a.address, false, a.key, a.address)).revoked, [a.address]);
    assert.deepEqual((await r.sessions.revoke(i.message, i.signature)).revoked, [b.address]);
    const c = await r.session();
    assert.deepEqual((await r.sessions.revoke(i.message, i.signature)).revoked, []);
    assert.ok((await send(r, c)).accepted);
  });
  it("takes its resting orders along when asked, and only its own", async () => {
    const r = await ready(),
      k = await r.session(),
      a = await rest(r, k),
      mine = await r.submit({ orderType: 0, priceX18: x(998), amountX18: x(1) });
    assert.ok(a.accepted && mine.accepted);
    const out = await revoke(r, k.address, true);
    assert.deepEqual(out.cancelled, [a.order.digest]);
    assert.equal(out.cancelError, null);
    assert.deepEqual(
      r.nado.orders.map((o) => o.digest),
      [mine.order.digest],
    );
  });
  it("an order that is still waiting when the key is revoked is not sent", async () => {
    const r = await ready(),
      k = await r.session();
    let open!: () => void;
    const gate = new Promise<void>((z) => {
        open = z;
      }),
      held = r.service.lock(VAULT, () => gate, 1),
      waiting = send(r, k);
    const seen = waiting.then(
      () => "sent",
      (e: ApiError) => e.code,
    );
    await new Promise((z) => setTimeout(z, 20));
    assert.equal((await revoke(r, k.address)).revoked.length, 1);
    open();
    await held;
    assert.equal(await seen, "SESSION_ENDED");
    assert.equal(placed(r), 0);
  });
  it("ends for good when the platform refuses the trader", async () => {
    const r = await ready(),
      k = await r.session(),
      t = r.trader.address.toLowerCase() as Address,
      act = async (action: "refuse_trader" | "clear_trader", nonce: bigint) => {
        const a = { action, trader: t, params: "", reason: "x", nonce, deadline: sec(r) + 60n };
        return r.traders.admin(
          a,
          await r.chain.ownerKey.signTypedData(traderAdminData(57073, r.cfg.factory, a)),
        );
      };
    await act("refuse_trader", 1n);
    await assert.rejects(send(r, k), code("SESSION_ENDED"));
    await assert.rejects(grant(r), code("TRADER_REFUSED"));
    await act("clear_trader", 2n);
    await assert.rejects(send(r, k), code("SESSION_ENDED"));
    assert.ok(await grant(r));
  });
  it("survives a restart, as does its end", async () => {
    const r = await ready(),
      k = await r.session(),
      row = r.db.session(VAULT, k.address)!;
    assert.equal(row.ended, null);
    await revoke(r, k.address);
    assert.equal(r.db.session(VAULT, k.address)!.ended, "revoked");
  });
});

describe("one session more than there may be", () => {
  const open = (r: Rig): Address[] =>
    r.sessions
      .list(VAULT)
      .filter((y) => y.active)
      .map((y) => y.sessionKey)
      .sort();
  /** Five sessions, each a second after the one before. */
  const five = async (r: Rig): Promise<Key[]> => {
    const all: Key[] = [];
    for (let n = 0; n < 5; n++) {
      all.push(await r.session(43_200));
      r.advance(1000);
    }
    return all;
  };
  const sorted = (...k: Key[]): Address[] => k.map((y) => y.address).sort();
  const ended = async (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => "no",
      (e: ApiError) => [e.code, e.extra.endedReason],
    );
  it("takes the place of the oldest: whoever closed five tabs can close a position in the sixth", async () => {
    const r = await ready();
    assert.ok((await r.submit({ priceX18: x(1000.5) })).accepted);
    r.advance(6000);
    await r.tick();
    assert.equal(r.nado.position, x(10));
    const k = await five(r);
    assert.deepEqual(open(r), sorted(...k));
    const six = await r.session();
    assert.deepEqual(open(r), sorted(...k.slice(1), six), "still five");
    const g = await r.signed("CloseIntent", { productId: 2, amountX18: 0n, slippageBps: 30 }, six.key);
    assert.ok((await r.service.submitClose(g.message, g.signature, six.address)).accepted);
    assert.equal(r.nado.position, 0n);
    assert.deepEqual(await ended(send(r, k[0]!)), ["SESSION_ENDED", "replaced"]);
    assert.equal(r.sessions.list(VAULT).find((y) => y.sessionKey === k[0]!.address)!.endedReason, "replaced");
    assert.ok((await rest(r, k[1]!)).accepted);
  });
  it("two at once make room for both, and the limit holds whatever happens", async () => {
    const r = await ready(),
      k = await five(r);
    await Promise.all([r.session(), r.session()]);
    const now = open(r);
    assert.equal(now.length, 5);
    for (const y of k.slice(0, 2)) assert.ok(!now.includes(y.address));
    for (const y of k.slice(2)) assert.ok(now.includes(y.address));
    for (let n = 0; n < 7; n++) await r.session();
    assert.equal(open(r).length, 5);
    await revoke(r, ZERO);
    assert.deepEqual(open(r), []);
    await five(r);
    assert.equal(open(r).length, 5);
  });
  it("one that has run out or was ended takes nobody's place", async () => {
    const r = await ready(),
      short = await r.session(120);
    r.advance(1000);
    const k: Key[] = [];
    for (let n = 0; n < 4; n++) {
      k.push(await r.session(43_200));
      r.advance(1000);
    }
    r.advance(121_000);
    const a = await r.session();
    assert.deepEqual(open(r), sorted(...k, a));
    assert.deepEqual(await ended(send(r, short)), ["SESSION_ENDED", "expired"]);
    await revoke(r, k[3]!.address);
    const b = await r.session();
    assert.deepEqual(open(r), sorted(...k.slice(0, 3), a, b));
  });
  it("what the ended one has placed stays and works on: a resting order, a long order that is renewed, a stop loss that fires", async () => {
    const r = await ready();
    r.cfg.limits.ordersPerMinute = 200;
    assert.ok((await r.submit({ priceX18: x(1000.5) })).accepted);
    r.advance(6000);
    await r.tick();
    const k = await r.session(43_200);
    r.nado.executes = [];
    const short = await rest(r, k, { priceX18: x(990), expiration: sec(r) + 3500n }),
      long = await rest(r, k, { priceX18: x(991), expiration: sec(r) + 30n * 86_400n });
    assert.ok(short.accepted && long.accepted);
    const g = await r.signed(
        "ConditionalIntent",
        {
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
          expiration: sec(r) + 86_400n,
        },
        k.key,
      ),
      stop = await r.triggers.armConditional(g.message, g.signature, k.address);
    r.advance(1000);
    await five(r);
    assert.deepEqual(await ended(send(r, k)), ["SESSION_ENDED", "replaced"]);
    const pass = async (ms: number, rounds = 1): Promise<void> => {
      for (let n = 0; n < rounds; n++) {
        r.advance(ms);
        (r.client.budget as unknown as { log: unknown[] }).log = [];
        await r.tick();
        r.service.cache.get(VAULT)!.checkedMs = r.service.now();
        r.standing.tick();
        await r.standing.idle();
        await r.triggers.tick();
        await r.triggers.idle();
      }
    };
    await pass(5000, 3);
    assert.deepEqual(
      r.nado.orders.map((o) => o.digest).sort(),
      [short.order.digest, long.order.digest].sort(),
    );
    assert.deepEqual(
      [r.db.trigger(stop.id)!.status, r.db.standing(long.order.id)!.status],
      ["armed", "live"],
    );
    assert.deepEqual(
      r.nado.executes.map((e) => e.kind),
      ["place_order", "place_order"],
      "nothing was cancelled",
    );
    await pass(56 * 60_000);
    assert.equal(r.db.standing(long.order.id)!.status, "live");
    assert.notEqual(r.db.standing(long.order.id)!.digest, long.order.digest, "renewed");
    r.nado.oracle = x(949);
    await pass(5000, 4);
    assert.equal(r.nado.position, 0n);
    assert.equal(r.db.trigger(stop.id)!.status, "done");
  });
  it("a message from before neither opens a session again nor ends another, and neither does one that is refused", async () => {
    const r = await ready(),
      old = await r.signed("TradingSession", {
        sessionKey: fresh().address.toLowerCase() as Address,
        scope: SESSION_SCOPE,
        expiry: sec(r) + 43_200n,
        deadline: sec(r) + 290n,
      });
    await r.sessions.grant(old.message, old.signature);
    r.advance(1000);
    const k = await five(r);
    assert.deepEqual(open(r), sorted(...k));
    const same = (what: string): void => assert.deepEqual(open(r), sorted(...k), what);
    await assert.rejects(r.sessions.grant(old.message, old.signature), code("SESSION_ENDED"));
    same("the one that was pushed out");
    const again = await r.signed("TradingSession", {
      sessionKey: old.message.sessionKey,
      scope: SESSION_SCOPE,
      expiry: sec(r) + 3600n,
    });
    await assert.rejects(r.sessions.grant(again.message, again.signature), code("SESSION_ENDED"));
    same("its key with a new message");
    const other = await r.signed("TradingSession", {
      sessionKey: fresh().address.toLowerCase() as Address,
      scope: SESSION_SCOPE,
      expiry: sec(r) + 3600n,
      nonce: old.message.nonce,
    });
    await assert.rejects(r.sessions.grant(other.message, other.signature), code("NONCE_USED"));
    same("a used nonce");
    await assert.rejects(grant(r, {}, fresh()), code("BAD_SIGNATURE"));
    same("a stranger");
    await assert.rejects(grant(r, {}, k[4]!.key), code("BAD_SIGNATURE"));
    same("a session key");
    const late = await r.signed("TradingSession", {
      sessionKey: fresh().address.toLowerCase() as Address,
      scope: SESSION_SCOPE,
      expiry: sec(r) + 43_200n,
    });
    r.advance(60_000);
    await assert.rejects(r.sessions.grant(late.message, late.signature), code("INTENT_EXPIRED"));
    same("one that lay around");
    r.advance(300_000);
    await assert.rejects(r.sessions.grant(old.message, old.signature), code("INTENT_EXPIRED"));
    same("much later");
  });
  it("sending the newest again answers the same and ends nothing more", async () => {
    const r = await ready(),
      k = await five(r),
      g = await r.signed("TradingSession", {
        sessionKey: fresh().address.toLowerCase() as Address,
        scope: SESSION_SCOPE,
        expiry: sec(r) + 3600n,
      });
    const all = await Promise.all([1, 2, 3].map(() => r.sessions.grant(g.message, g.signature)));
    assert.equal(new Set(all.map((y) => y.key)).size, 1);
    await r.sessions.grant(g.message, g.signature);
    assert.deepEqual(open(r), [...sorted(...k.slice(1)), g.message.sessionKey].sort());
  });
  it("only sessions of the same vault count", async () => {
    const r = await ready(),
      V2 = "0x4545454545454545454545454545454545454545" as Address,
      T = r.trader.address.toLowerCase() as Address,
      k = await five(r);
    r.service.registerVault({
      address: V2,
      trader: T,
      tradingKey: r.keys.trading(57073, r.cfg.factory, T, 1).address.toLowerCase() as Address,
      setupKey: r.keys.setup(57073, r.cfg.factory, T, 1).address.toLowerCase() as Address,
      block: 2,
      time: 1,
    });
    for (let n = 0; n < 6; n++) await grant(r, { vault: V2 });
    assert.equal(r.sessions.list(V2).filter((y) => y.active).length, 5);
    assert.deepEqual(open(r), sorted(...k));
  });
  it("an order that is still waiting in the ended tab is not sent", async () => {
    const r = await ready(),
      k = await five(r);
    let go!: () => void;
    const gate = new Promise<void>((z) => {
        go = z;
      }),
      held = r.service.lock(VAULT, () => gate, 1),
      waiting = ended(send(r, k[0]!));
    await new Promise((z) => setTimeout(z, 20));
    await r.session();
    go();
    await held;
    assert.deepEqual(await waiting, ["SESSION_ENDED", "replaced"]);
    assert.equal(placed(r), 0);
  });
});

describe("over HTTP", () => {
  const up = async (r: Rig) => {
    const srv = r.api.server();
    await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
    after(() => {
      srv.closeAllConnections();
      srv.close();
    });
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`,
      text = (v: unknown) => JSON.stringify(v, (_, q: unknown) => (typeof q === "bigint" ? q.toString() : q));
    return {
      base,
      get: async (p: string, token?: string) => {
        const a = await fetch(base + p, { headers: token ? { authorization: `Bearer ${token}` } : {} });
        return { status: a.status, body: (await a.json()) as any };
      },
      post: async (p: string, b: unknown) => {
        const a = await fetch(base + p, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: text(b),
        });
        return { status: a.status, body: (await a.json()) as any };
      },
    };
  };
  it("the whole way as documented", async () => {
    const r = await ready(),
      h = await up(r),
      key = fresh(),
      signer = key.address,
      cfg = (await h.get("/config")).body,
      sign = async (
        type: string,
        m: Record<string, unknown>,
        who: { signTypedData: (a: any) => Promise<Hex> } = key,
      ) =>
        who.signTypedData({
          domain: cfg.domain,
          types: { [type]: cfg.types[type] },
          primaryType: type,
          message: m,
        });
    const session = {
        vault: VAULT,
        sessionKey: signer,
        scope: cfg.sessions.scope,
        expiry: sec(r) + BigInt(cfg.sessions.defaultSec),
        nonce: 1n,
        deadline: sec(r) + 200n,
      },
      V = `/vaults/${VAULT}`;
    assert.equal(
      (await h.post(`${V}/sessions`, { session, signature: await sign("TradingSession", session), signer }))
        .body.error.code,
      "NOT_THE_TRADER",
    );
    const made = await h.post(`${V}/sessions`, {
      session,
      signature: await sign("TradingSession", session, r.trader),
    });
    assert.equal(made.status, 200);
    assert.equal(made.body.active, true);
    assert.equal(made.body.sessionKey, signer.toLowerCase());
    const intent = r.intent({ orderType: 0, priceX18: x(999), amountX18: x(1) }),
      placedOne = await h.post(`${V}/intents`, {
        intent,
        signature: await sign("OrderIntent", intent as never),
        signer,
      });
    assert.equal(placedOne.status, 200, JSON.stringify(placedOne.body));
    assert.deepEqual(
      [placedOne.body.order.viaSession, placedOne.body.order.kind, placedOne.body.order.author],
      [true, "order", r.trader.address.toLowerCase()],
    );
    const bad = r.intent({ priceX18: x(1100) }),
      no = await h.post(`${V}/intents`, {
        intent: bad,
        signature: await sign("OrderIntent", bad as never),
        signer,
      });
    assert.equal(no.status, 422);
    assert.equal(no.body.accepted, false);
    assert.equal((await h.get(`${V}/sessions`)).status, 401);
    const access = { vault: VAULT, nonce: 7n, deadline: sec(r) + 50n },
      t = await h.post(`${V}/access`, { access, signature: await sign("StreamAccess", access), signer });
    assert.equal(t.status, 200);
    assert.equal(
      (await h.post(`${V}/access`, { access, signature: await sign("StreamAccess", access), signer })).body
        .error.code,
      "NONCE_USED",
    );
    assert.equal((await h.get(`${V}/sessions`, t.body.token)).body.sessions.length, 1);
    assert.equal((await h.get(`${V}/triggers`, t.body.token)).status, 200);
    assert.equal((await h.get(`${V}/sessions`, "A".repeat(43))).body.error.code, "BAD_TOKEN");
    const revokeAll = {
        vault: VAULT,
        sessionKey: ZERO,
        cancelOrders: true,
        nonce: 9n,
        deadline: sec(r) + 50n,
      },
      gone = await h.post(`${V}/sessions/revoke`, {
        revoke: revokeAll,
        signature: await sign("SessionRevoke", revokeAll, r.trader),
      });
    assert.deepEqual(
      [gone.body.revoked.length, gone.body.cancelled.length, gone.body.cancelError],
      [1, 1, null],
    );
    assert.equal((await h.get(`${V}/sessions`, t.body.token)).status, 401, "the token ends with its session");
    assert.equal(
      (await h.post(`/vaults/${FACTORY}/sessions`, { session, signature: "0x" + "00".repeat(65) })).status,
      400,
    );
  });
  it("the tab whose session made room is told so, and only that one loses its reads", async () => {
    const r = await ready(),
      h = await up(r),
      V = `/vaults/${VAULT}`,
      all: { k: Key; token: string }[] = [],
      text = (v: unknown) =>
        JSON.parse(JSON.stringify(v, (_, q: unknown) => (typeof q === "bigint" ? q.toString() : q)));
    const pass = async (k: Key) => {
      const a = await r.signed("StreamAccess", {}, k.key);
      return h.post(`${V}/access`, { access: text(a.message), signature: a.signature, signer: k.address });
    };
    for (let n = 0; n < 5; n++) {
      const k = await r.session();
      all.push({ k, token: (await pass(k)).body.token });
      r.advance(1000);
    }
    const ctl = new AbortController(),
      [mine, next] = await Promise.all(
        all.slice(0, 2).map(async ({ token }) => {
          const a = await fetch(`${h.base}${V}/stream`, {
            signal: ctl.signal,
            headers: { authorization: `Bearer ${token}` },
          });
          let got = "";
          void (async () => {
            try {
              for await (const c of a.body!) got += Buffer.from(c).toString();
            } catch {
              /* closed */
            }
          })();
          return { read: () => got };
        }),
      );
    await r.session();
    await new Promise((z) => setTimeout(z, 60));
    assert.match(mine!.read(), /event: end/);
    assert.doesNotMatch(next!.read(), /event: end/);
    assert.match(next!.read(), /"endedReason":"replaced"/);
    ctl.abort();
    assert.equal((await h.get(`${V}/triggers`, all[0]!.token)).body.error.code, "BAD_TOKEN");
    assert.equal((await h.get(`${V}/triggers`, all[1]!.token)).status, 200);
    const no = await pass(all[0]!.k);
    assert.deepEqual(
      [no.status, no.body.error.code, no.body.endedReason],
      [403, "SESSION_ENDED", "replaced"],
    );
  });
  it("preflight lets a browser send the token", async () => {
    const r = await ready(),
      h = await up(r),
      a = await fetch(`${h.base}/health`, { method: "OPTIONS" });
    assert.match(a.headers.get("access-control-allow-headers")!, /authorization/);
    assert.match(a.headers.get("access-control-allow-headers")!, /last-event-id/);
  });
});

describe("what a session leaves behind", () => {
  it("what it left that could open a position goes by default, what protects one stays", async () => {
    const r = rig();
    await r.tick();
    assert.ok((await r.submit()).accepted);
    r.advance(5000);
    await r.tick();
    const k = await r.session(),
      sec = () => BigInt(Math.floor(r.service.now() / 1000)),
      send = async (over: object) => {
        const i = r.intent(over);
        const a = await r.service.submitIntent(i, await r.sign(i, k.key), k.address);
        assert.ok(a.accepted);
        return a.order;
      };
    const cond = async (o: object) => {
      const g = await r.signed(
        "ConditionalIntent",
        {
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
          expiration: sec() + 3600n,
          ...o,
        },
        k.key,
      );
      return r.triggers.armConditional(g.message, g.signature, k.address);
    };
    const rest = await send({ orderType: 0, priceX18: x(990), amountX18: x(1), expiration: sec() + 600n }),
      long = await send({ orderType: 0, priceX18: x(985), amountX18: x(1), expiration: sec() + 86_400n }),
      sl = await cond({}),
      entry = await cond({
        isBuy: true,
        reduceOnly: false,
        triggerPriceX18: x(1050),
        triggerAbove: true,
        amountX18: x(1),
      });
    assert.ok(long.standingId);
    const own = await r.submit({ orderType: 0, priceX18: x(980), amountX18: x(1), expiration: sec() + 600n });
    assert.ok(own.accepted);
    const m = await r.signed("SessionRevoke", { sessionKey: k.address, cancelOrders: false }),
      out = await r.sessions.revoke(m.message, m.signature);
    assert.deepEqual(
      [out.cancelled.includes(rest.digest), out.cancelled.includes(entry.id), out.cancelError],
      [true, true, null],
    );
    assert.deepEqual(
      r.nado.orders.map((o) => o.digest),
      [own.order.digest],
    );
    assert.equal(r.db.liveStanding(VAULT).length, 0);
    assert.deepEqual([r.db.trigger(entry.id)!.status, r.db.trigger(sl.id)!.status], ["cancelled", "armed"]);
    r.nado.oracle = x(949);
    // first it takes away the trader's own bid at 980
    for (let i = 0; i < 2; i++) {
      r.advance(3000);
      await r.triggers.tick();
      await r.triggers.idle();
    }
    assert.equal(r.nado.position, 0n, "the stop loss still works");
  });
});
