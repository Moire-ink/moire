/**
 * Losses stay bounded when the market, the archive or a participant misbehaves; and honest traders and
 * genuine exits are not in the way. Offline, with an in-memory Nado and chain.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { cancelIntentData, adminActionData } from "../src/messages.ts";
import { parseMatches, parseSymbols, inLane, LANES, WeightBudget } from "../src/nado/client.ts";
import { analyseCounterparties, type Fill } from "../src/risk/detector.ts";
import { computeMode, evaluateOrder } from "../src/risk/engine.ts";
import { setLogSink } from "../src/log.ts";
import { ApiError } from "../src/service.ts";
import { visitor } from "../src/http.ts";
import { rig, VAULT, type Rig } from "./fake.ts";
import { book, ctx, L, order, x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const $ = (v: bigint): number => Number(v) / 1e18,
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Hook = (url: string, body: any) => unknown;

/** Answers a request to Nado in the fake's place when `f` returns something. */
const hook = (r: Rig, f: Hook) => {
  const real = r.nado.fetch;
  (r.client as any).fetchFn = async (u: any, i: any) => {
    const b = i?.body ? JSON.parse(String(i.body)) : null,
      y = await f(String(u), b);
    return y === undefined ? real(u, i) : new Response(JSON.stringify(y), { status: 200 });
  };
};

const refusedBy = async (r: Rig, o: any): Promise<string[] | null> => {
  const y = await r.submit(o);
  return y.accepted ? null : y.decision.violations.map((v) => v.code);
};

const alerts = (r: Rig): string[] => r.db.alerts(VAULT, 99).map((a) => a.code);

const code =
  (c: string) =>
  (e: unknown): boolean =>
    e instanceof ApiError && e.code === c;

const mode = (r: Rig) => r.service.context(r.service.vault(VAULT)).then((c) => r.service.mode(c));
let an = 1n;

const act = async (r: Rig, action: string, vault = VAULT) => {
  const a = {
    action,
    vault,
    reason: "test",
    nonce: ++an,
    deadline: BigInt(Math.floor(r.service.now() / 1000) + 60),
  } as never;
  return r.service.admin(
    a,
    await r.chain.ownerKey.signTypedData(adminActionData(57073, r.cfg.factory, a) as never),
  );
};

/** Runs the keeper every five seconds of the vault's time, until `done`. Returns the seconds it took. */
/**
 * Keeper passes, five seconds apart. The quota is emptied each time, as it runs on real time, of which almost
 * none passes here.
 */
const run = async (
  r: Rig,
  maxSec: number,
  done: () => boolean = () => false,
  each: () => void = () => undefined,
): Promise<number> => {
  let sec = 0;
  for (; sec < maxSec && !done(); sec += 5) {
    each();
    (r.client.budget as any).log = [];
    await r.tick();
    r.advance(5000);
  }
  return sec;
};

const levels = (
  r: Rig,
  bids: [bps: number, size: number][],
  asks: [number, number][] = [
    [1, 200],
    [5, 200],
  ],
) => {
  r.nado.levels = (side: 1 | -1) =>
    (side === 1 ? asks : bids).map(([b, q]) => {
      const p = r.nado.oracle + (r.nado.oracle * BigInt(Math.round(side * b * 10))) / 100_000n,
        tick = x(0.01);
      return [String((p / tick) * tick), String(x(q))];
    });
};

/** A vault that has to sell `size` at 1000, into a book that only has what it shows. */
const holding = async (size: number, o: { status?: "Closing"; equity?: number } = {}): Promise<Rig> => {
  const r = rig();
  r.nado.realBook = true;
  r.chain.snap.maxLeverageX100 = 5000;
  r.chain.reverts.add("settle");
  r.nado.quote = x(o.equity ?? 20_000);
  if (o.status) r.chain.snap.status = o.status;
  r.nado.position = x(size);
  r.nado.vQuote = -x(size * 1000);
  r.db.setPosition(VAULT, 2, x(size));
  return r;
};

/** Lost to prices alone, without fees. */
const priceLoss = (r: Rig, start: bigint): number =>
  $(start - r.nado.equity()) - r.nado.matches.reduce((t, m) => t + Number(m.fee as string) / 1e18, 0);

const http = async (r: Rig) => {
  const srv = r.api.server();
  await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
  after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`,
    text = (v: unknown) => JSON.stringify(v, (_, y: unknown) => (typeof y === "bigint" ? y.toString() : y));
  const ask = async (p: string, init: RequestInit) => {
    const q = await fetch(base + p, init);
    return { status: q.status, body: (await q.json()) as any };
  };
  return {
    get: (p: string, ip = "9.9.9.9") => ask(p, { headers: { "x-forwarded-for": ip } }),
    post: (p: string, b: unknown, ip = "9.9.9.9") =>
      ask(p, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: text(b),
      }),
  };
};

describe("forced unwind", () => {
  const farBids: [number, number][] = [[150, 400]]; // the only bid there is, 1.5% under the oracle
  it("closing the vault in front of an empty book costs no more than the daily cap", async () => {
    const r = await holding(100, { status: "Closing" });
    levels(r, farBids);
    const start = r.nado.equity();
    await run(r, 3600);
    assert.ok(priceLoss(r, start) <= 200.01, `lost ${priceLoss(r, start)}`);
    assert.ok(r.nado.position > 0n);
    assert.ok(priceLoss(r, start) > 100, "the cap has to be used, or this test proves nothing");
    assert.ok(alerts(r).includes("UNWIND_COST_CAP"));
    assert.equal(r.keeper.state(VAULT).capped, true);
  });
  it("at 40x, the cap and the tight band together bound the cost of closing everything", async () => {
    const r = await holding(800, { status: "Closing" }),
      start = r.nado.equity();
    hook(r, async (u, b) => {
      if (b?.type !== "all_products" && b?.type !== "subaccount_info") return undefined;
      const q = (await (await r.nado.fetch(u, { body: JSON.stringify(b) })).json()) as any,
        m = (r.nado.position * r.nado.oracle) / x(1) / 100n;
      if (b.type === "all_products")
        q.data.perp_products[0].risk = {
          long_weight_maintenance_x18: String(x(0.99)),
          short_weight_maintenance_x18: String(x(1.01)),
        };
      else {
        q.data.healths[1].health = String(r.nado.equity() - m);
        q.data.healths[0].health = String(r.nado.equity() - 2n * m);
      }
      return q;
    });
    // Every slice is filled at the worst price the relay allows at that moment.
    r.nado.fillAtLimit = true;
    r.nado.realBook = false;
    levels(r, [[150, 5000]]);
    await run(r, 3600, () => r.nado.position === 0n);
    const lost = priceLoss(r, start);
    assert.ok(lost > 200 && lost <= 402, `${lost}`);
  });
  it("the band does not widen because time passes, nor while slices fill", async () => {
    const r = await holding(100, { status: "Closing" });
    levels(r, [
      [1, 8],
      [5, 8],
      [10, 8],
    ]);
    await run(r, 120);
    assert.ok(r.nado.matches.length > 3);
    assert.equal(r.keeper.state(VAULT).unwind.get(2)?.step ?? 0, 0);
    const n = await holding(100, { status: "Closing" });
    levels(n, farBids);
    await run(n, 100);
    assert.equal(n.nado.position, x(100));
    assert.equal(n.keeper.state(VAULT).unwind.get(2)!.step, 0);
  });
  it("it does widen over minutes when slices were sent and nobody took them", async () => {
    const r = await holding(20, { status: "Closing" });
    levels(r, [[45, 100]]);
    const sec = await run(r, 900, () => r.nado.position === 0n),
      sent = r.nado.executes.filter((e) => e.kind === "place_order").length;
    assert.equal(r.nado.position, 0n);
    assert.ok(sec >= 180 && sec <= 300, `${sec} s`);
    assert.ok(sent >= L.unwindMissesPerStep + 1);
  });
  it("the owner can let it finish: more cost for an hour, but not without limit", async () => {
    const r = await holding(100, { status: "Closing" });
    levels(r, farBids);
    const start = r.nado.equity();
    await run(r, 1800);
    const before = priceLoss(r, start),
      left = r.nado.position;
    await assert.rejects(
      r.service.admin(
        {
          action: "widen_unwind_vault",
          vault: VAULT,
          reason: "x",
          nonce: 7n,
          deadline: BigInt(Math.floor(r.service.now() / 1000) + 60),
        } as never,
        `0x${"11".repeat(65)}`,
      ),
    );
    await act(r, "widen_unwind_vault");
    await run(r, 1200);
    assert.ok(r.nado.position < left);
    const more = priceLoss(r, start) - before;
    assert.ok(more > 300 && more <= 600.01, `${more}`);
  });
  it("a genuine exit finishes in a falling market with a thin book", async () => {
    const r = await holding(100, { status: "Closing" });
    levels(r, [
      [2, 3],
      [6, 3],
      [12, 3],
      [25, 3],
    ]);
    const start = r.nado.equity();
    let fall = 0;
    await run(
      r,
      1800,
      () => r.nado.position === 0n,
      () => {
        const was = r.nado.oracle;
        if (r.nado.oracle > x(970)) r.nado.oracle -= x(0.5);
        fall += $(was - r.nado.oracle) * $(r.nado.position);
      },
    );
    assert.equal(r.nado.position, 0n);
    const paid = priceLoss(r, start) - fall;
    assert.ok(paid < 200 && paid > 0);
  });
  it("when the cap is spent, an honest bid at a fair price still ends the exit", async () => {
    const r = await holding(100, { status: "Closing" });
    levels(r, farBids);
    await run(r, 1800);
    assert.equal(r.keeper.state(VAULT).capped, true);
    assert.ok(r.nado.position > 0n);
    levels(r, [
      [3, 50],
      [8, 50],
    ]);
    await run(r, 300, () => r.nado.position === 0n);
    assert.equal(r.nado.position, 0n);
  });
  it("close to liquidation there is no cap and no waiting, but never a price worse than liquidation itself", async () => {
    const r = await holding(100, { equity: 3500 });
    levels(r, [[55, 20]]); // 3% maintenance on $100,000: 86% of equity is margin
    const sec = await run(r, 300, () => $(r.nado.position) * 30 < 0.8 * $(r.nado.equity()));
    assert.ok(sec > 0 && sec <= 90, `${sec} s`); // below 80% the ordinary rules apply again
    const s = await holding(100, { equity: 3500 });
    levels(s, [[61, 100]]);
    await run(s, 300);
    assert.equal(s.nado.position, x(100)); // the penalty is 60 bps here
  });
  it("a redemption costs no more than the cap either, and trading for new risk stops with it", async () => {
    const r = await holding(100);
    r.chain.snap.cutoffSec = Math.floor(r.service.now() / 1000) - 1;
    r.requestRedeem(15_000n * 10n ** 18n, 1);
    levels(r, farBids);
    const start = r.nado.equity();
    await run(r, 1800);
    const lost = priceLoss(r, start);
    assert.ok(lost > 50 && lost <= 200.01, `${lost}`);
    assert.ok(["REDUCE_ONLY_MODE", "VAULT_HALTED"].includes((await refusedBy(r, {}))![0]!));
  });
  it("a vault that the detector has halted is flattened gently: at the tight band only, however long it takes", async () => {
    const r = await holding(100);
    await r.tick();
    r.db.patchVault(VAULT, { cp_flag: 1 });
    levels(r, [[15, 400]]);
    await run(r, 600);
    assert.equal(r.nado.position, x(100));
    levels(r, [[4, 400]]);
    await run(r, 60, () => r.nado.position === 0n);
    assert.equal(r.nado.position, 0n);
  });
  it("stocks at the weekend are sold at the tight band only, as their oracle is thin then; an emergency still sells", async () => {
    const weekend = (r: Rig) => {
      hook(r, async (u) => {
        if (!u.endsWith("/v2/symbols")) return undefined;
        const s = (await (await r.nado.fetch(u)).json()) as any;
        s["BTC-PERP"].symbol = "AAPL-PERP";
        s["BTC-PERP"].price_feed = { oracle: { primary: "pyth", weekend: "median_exchanges" } };
        s["BTC-PERP"].market_hours = { is_open: false };
        return s;
      });
    };
    const r = await holding(100, { status: "Closing" });
    weekend(r);
    levels(r, [[25, 400]]);
    await run(r, 900);
    assert.equal(r.nado.position, x(100));
    levels(r, [[5, 400]]);
    await run(r, 60, () => r.nado.position === 0n);
    assert.equal(r.nado.position, 0n);
    const e = await holding(100, { equity: 3500 });
    weekend(e);
    levels(e, [[25, 400]]);
    await run(e, 30);
    assert.ok(e.nado.position < x(100));
  });
});

describe("the archive lags behind", () => {
  const churn = async (r: Rig, orders: number) => {
    const start = r.nado.equity();
    await r.tick();
    for (let n = 0; n < orders; n++) {
      const buy = r.nado.position <= 0n;
      if (await refusedBy(r, { isBuy: buy, priceX18: x(buy ? 1003 : 997), amountX18: x(n === 0 ? 30 : 60) }))
        break;
      for (let i = 0; i < 5; i++) {
        r.advance(5000);
        await r.tick();
      }
    }
    return { lost: priceLoss(r, start) };
  };
  it("fills that never reach the archive keep their reservation, and the vault goes reduce-only", async () => {
    const r = rig();
    r.nado.fillAtLimit = true;
    r.nado.archiveLagMs = 86400_000;
    const { lost } = await churn(r, 200);
    assert.ok(lost <= 200.01);
    assert.ok(alerts(r).includes("FILLS_UNCONFIRMED"));
    assert.ok((await mode(r)).reasons.some((x) => x.code === "FILLS_UNCONFIRMED"));
  });
  it("an archive that claims to be current but misses this vault's fills is caught by the position", async () => {
    const r = rig();
    r.nado.fillAtLimit = true;
    hook(r, (_, b) =>
      b?.matches?.subaccounts ? { matches: [], txs: [] } : b?.orders ? { orders: [] } : undefined,
    );
    const { lost } = await churn(r, 200);
    assert.ok(lost <= 200.01, `${lost}`);
    assert.ok(alerts(r).includes("FILLS_UNCONFIRMED"));
  });
  it("a round trip inside the lag, which leaves no trace in the position, is not given back either", async () => {
    const r = rig();
    r.nado.fillAtLimit = true;
    await r.tick();
    r.nado.archiveLagMs = 60_000;
    let lost = r.nado.equity();
    assert.equal(await refusedBy(r, { priceX18: x(1003), amountX18: x(30) }), null);
    assert.equal(await refusedBy(r, { isBuy: false, priceX18: x(997), amountX18: x(30) }), null);
    assert.equal(r.nado.position, 0n);
    r.advance(20_000);
    await r.tick();
    r.advance(5000);
    await r.tick();
    assert.equal(r.db.liveOrders(VAULT).length, 2, "still reserved");
    // $180 of $200 is spoken for
    assert.ok((await refusedBy(r, { priceX18: x(1003), amountX18: x(30) }))?.length);
    r.advance(60_000);
    await run(r, 60);
    assert.equal(r.db.liveOrders(VAULT).length, 0);
    assert.ok($(r.service.history(r.service.vault(VAULT), r.chain.snap).costUsed24hX18) > 179);
    assert.ok(lost > r.nado.equity());
  });
  it("ordinary lag of a few seconds is no reason to stop anybody", async () => {
    const r = rig();
    await r.tick();
    r.nado.archiveLagMs = 5000;
    for (let i = 0; i < 6; i++) {
      assert.equal(
        await refusedBy(r, {
          isBuy: i % 2 === 0,
          priceX18: x(i % 2 === 0 ? 1000.5 : 999.5),
          amountX18: x(5),
        }),
        null,
      );
      r.advance(5000);
      await r.tick();
    }
    assert.ok(!alerts(r).includes("FILLS_UNCONFIRMED"));
    await run(r, 30);
    assert.equal(r.db.liveOrders(VAULT).length, 0);
    assert.equal((await mode(r)).mode, "normal");
  });
  it("the owner can accept the position as it is", async () => {
    const r = rig();
    await r.tick();
    r.nado.position = x(5);
    r.nado.vQuote = -x(5000);
    await run(r, 60);
    assert.ok((await mode(r)).reasons.some((x) => x.code === "FILLS_UNCONFIRMED"));
    await act(r, "resume_vault");
    await run(r, 10);
    assert.equal((await mode(r)).mode, "normal");
  });
});

describe("one trader cannot stall the relay", () => {
  it("a flood is refused before anything is read from Nado, and the keeper goes first", async () => {
    const r = rig();
    r.chain.snap.pendingDepositAssets = 1n;
    r.chain.reverts.add("settle");
    await r.tick();
    let requests = 0;
    hook(r, async () => {
      requests++;
      await sleep(25);
      return undefined;
    });
    let t = Date.now();
    await r.tick();
    const calm = Date.now() - t;
    const signed = await Promise.all(
      Array.from({ length: 100 }, async () => {
        const i = r.intent({ priceX18: x(2000) });
        return [i, await r.sign(i)] as const;
      }),
    );
    requests = 0;
    const seen: string[] = [],
      flood = signed.map(([i, s]) =>
        r.service
          .submitIntent(i, s)
          .then(
            () => "decided",
            (e: ApiError) => e.code,
          )
          .then((c) => seen.push(c)),
      );
    await sleep(200);
    t = Date.now();
    await r.tick();
    const busy = Date.now() - t;
    await Promise.all(flood);
    assert.ok(busy < calm * 2 + 150);
    assert.ok(seen.filter((c) => c === "decided").length <= 4);
    assert.ok(seen.every((c) => ["decided", "VAULT_BUSY", "RATE_LIMITED", "BUSY"].includes(c)));
  });
  it("tries count even when they end without an answer", async () => {
    const r = rig();
    await r.tick();
    hook(r, (_, b) => {
      if (b?.type === "market_liquidity") throw new Error("timeout");
      return undefined;
    });
    const got: string[] = [];
    for (let i = 0; i < 25; i++)
      got.push(
        await r.submit().then(
          () => "ok",
          (e: ApiError) => e.code,
        ),
      );
    assert.ok(got.slice(0, 5).every((c) => c === "DATA_UNAVAILABLE"));
    assert.ok(["RATE_LIMITED", "BUSY"].includes(got.at(-1)!));
  });
  it("the same intent sent many times at once is one order with one answer", async () => {
    const r = rig();
    await r.tick();
    const i = r.intent(),
      s = await r.sign(i),
      all = await Promise.all(Array.from({ length: 10 }, () => r.service.submitIntent(i, s)));
    assert.equal(r.nado.executes.length, 1);
    assert.equal(new Set(all.map((a) => (a.accepted ? a.order.digest : ""))).size, 1);
    assert.equal((await r.service.submitIntent(i, s)).accepted, true);
    assert.equal(r.nado.executes.length, 1);
    await assert.rejects(async () => {
      const j = { ...i, amountX18: x(1) };
      return r.service.submitIntent(j, await r.sign(j));
    }, code("NONCE_USED"));
  });
  it("two different intents at once cannot use the same budget", async () => {
    const r = rig();
    await r.tick();
    r.nado.next = "processed_no_answer";
    const two = await Promise.all([0, 1].map(() => r.submit({ priceX18: x(1003), amountX18: x(40) })));
    assert.equal(two.filter((a) => a.accepted).length, 1);
  });
  it("a vault that hangs is left alone after its time; the others go on, and it is not started twice", async () => {
    const r = rig({ env: { KEEPER_VAULT_TIMEOUT_MS: "1000" } }),
      V2 = "0x5555555555555555555555555555555555555555",
      t = r.trader.address.toLowerCase() as never,
      real = r.chain.snapshot;
    let hung = 0;
    r.service.registerVault({
      address: V2,
      trader: t,
      tradingKey: r.keys.trading(57073, r.cfg.factory, t, 1).address.toLowerCase() as never,
      setupKey: r.keys.setup(57073, r.cfg.factory, t, 1).address.toLowerCase() as never,
      block: 2,
      time: 1,
    });
    assert.equal(r.db.vaults().length, 2);
    (r.chain as any).snapshot = (a: string) => (a === V2 ? (hung++, new Promise(() => undefined)) : real());
    r.requestRedeem(10n ** 21n);
    const at = Date.now();
    await r.keeper.tick();
    assert.ok(Date.now() - at < 2500);
    assert.match(r.keeper.lastError!, /longer than 1 s/);
    assert.equal(r.chain.sent.at(-1)?.fn, "settle");
    await r.keeper.tick();
    assert.equal(hung, 1);
    assert.match(r.db.vault(V2)!.lastError!, /has been running/);
    assert.equal(r.db.vault(VAULT)!.lastError, null);
  });
});

describe("anonymous reads", () => {
  it("previews from a thousand addresses never touch the quota of traders or the keeper", async () => {
    const r = rig({ env: { TRUST_PROXY: "true" } });
    await r.tick();
    const h = await http(r),
      w = () => r.client.budget.used(60_000, Date.now(), "public");
    let ok = 0;
    for (let n = 0; n < 1000; n += 50)
      await Promise.all(
        Array.from({ length: 50 }, async (_, i) => {
          if (n % 100 === 0) r.advance(1);
          const q = await h.post(`/vaults/${VAULT}/preview`, { intent: r.intent() }, `10.0.${n % 250}.${i}`);
          if (q.status === 200) ok++;
        }),
      );
    assert.ok(ok > 500);
    assert.ok(w() <= LANES.public[0]);
    assert.equal(r.client.budget.hasRoom(), true);
    assert.ok((await r.submit()).accepted);
  });
  it("with the public share used up, pages show their last figures and the relay goes on working", async () => {
    const r = rig({ env: { TRUST_PROXY: "true" } });
    await r.tick();
    const h = await http(r);
    assert.equal((await h.get(`/vaults/${VAULT}/risk`)).status, 200);
    inLane("public", () => r.client.budget.spend(10_000));
    await sleep(5100);
    assert.equal((await h.get(`/vaults/${VAULT}/risk`)).status, 200);
    const p = await h.post(`/vaults/${VAULT}/preview`, { intent: r.intent() });
    assert.equal(p.status, 503);
    assert.equal(p.body.error.code, "BUSY");
    assert.ok((await r.submit()).accepted);
    r.advance(5000);
    await r.tick();
  });
  it("one visitor can only start so many reads; an IPv6 network counts as one visitor", async () => {
    assert.equal(visitor("2001:db8:1:2:aaaa::1"), visitor("2001:0db8:0001:0002:ffff:1:2:3"));
    assert.notEqual(visitor("2001:db8:1:2::1"), visitor("2001:db8:1:3::1"));
    assert.equal(visitor("::ffff:1.2.3.4"), "1.2.3.4");
    assert.equal(visitor("::1"), "0:0:0:0::/64");
  });
  it("the three shares together stay under Nado's limits, and one vault cannot take the traders' share", () => {
    const sum = (i: 0 | 1) => LANES.keeper[i] + LANES.trader[i] + LANES.public[i];
    assert.ok(sum(0) <= 2400 * 0.95 && sum(1) <= 400 * 0.95);
    const b = new WeightBudget();
    let n = 0;
    for (let t = 0; t < 60_000; t += 1000) {
      const leave = b.enter("trader", "0xa", t);
      if (leave) {
        inLane("trader", () => b.spend(14, t), "0xa");
        n++;
        leave();
      }
    }
    assert.ok(n >= 20 && n <= 25, `${n}`);
    assert.ok(b.enter("trader", "0xb", 60_000));
    assert.ok(b.hasRoom(60_000));
  });
});

describe("cost is measured from the price the band uses", () => {
  it("buying 15 bps over the market is charged as such when the oracle hides it", () => {
    const d = evaluateOrder(order({ priceX18: x(1000), amountX18: x(59) }), ctx({ book: book(998.5) }), L);
    assert.equal(d.metrics.worstCaseCostX18, x(88.5));
    assert.equal(d.ok, true);
  });
  it("the fill is booked the same way, and the mid is stored", async () => {
    const r = rig();
    await r.tick();
    r.nado.fillAtLimit = true;
    r.nado.levels = (side) =>
      [1, 5, 10, 20].map((b) => [
        String(x(Math.round(99850 * (1 + (side * b) / 10_000)) / 100)),
        String(x(200)),
      ]);
    assert.equal(await refusedBy(r, { priceX18: x(1000), amountX18: x(50) }), null);
    r.advance(5000);
    await r.tick();
    const c = $(r.service.history(r.service.vault(VAULT), r.chain.snap).costUsed24hX18);
    assert.ok(c > 74 && c < 76, `${c}`);
    assert.ok(r.db.prices(2, 0, 2 ** 45).some((p) => p.mid !== null && $(p.mid) < 999));
  });
  it("reductions may use half as much again as the daily budget, and no more", () => {
    const pos = { positions: [{ productId: 2, amountX18: x(59), vQuoteX18: x(-59_000) }] },
      cost = (n: number) => ({ costUsed24hX18: x(n), costUsed7dX18: x(n), costUsed30dX18: x(n) });
    const sell = (used: number, size: number) =>
      evaluateOrder(
        order({ isBuy: false, reduceOnly: true, priceX18: x(997), amountX18: x(size) }),
        ctx({ account: pos, history: cost(used) }),
        L,
      );
    assert.equal(sell(199, 33).ok, true);
    assert.equal(sell(298, 1).ok, false);
  });
});

describe("resting orders", () => {
  const jump = async (o: { gapMs?: number } = {}) => {
    const r = rig();
    await r.tick();
    assert.equal(
      await refusedBy(r, {
        orderType: 0,
        priceX18: x(1000),
        amountX18: x(59),
        expiration: BigInt(Math.floor(Date.now() / 1000) + 600),
      }),
      null,
    );
    const reserved = $(
        r.service.budgets(VAULT, await r.service.context(r.service.vault(VAULT))).executionCost24h
          .reservedX18,
      ),
      d = r.db.liveOrders(VAULT)[0]!.digest;
    r.advance(o.gapMs ?? 0);
    r.nado.oracle = x(990);
    r.nado.fill(d, x(59), x(1000));
    r.nado.orders = [];
    r.advance(o.gapMs ?? 0);
    r.advance(2000);
    await run(r, 20);
    return { r, reserved };
  };
  it("an order at the market reserves a move of the price, so one jump ends trading for the day", async () => {
    const { r, reserved } = await jump(),
      used = $(r.service.history(r.service.vault(VAULT), r.chain.snap).costUsed24hX18);
    assert.equal(reserved, 118); // 20 bps of $59,000
    assert.ok(used >= 580, `${used}`);
    // halted when one unknown wallet got it all
    assert.ok(["REDUCE_ONLY_MODE", "VAULT_HALTED"].includes((await refusedBy(r, { amountX18: x(1) }))![0]!));
  });
  it("a missing price is the worst case, never zero", async () => {
    const { r } = await jump({ gapMs: 60_000 });
    assert.ok($(r.service.history(r.service.vault(VAULT), r.chain.snap).costUsed24hX18) >= 590);
  });
  it("what may rest near the market follows from the budget; far from it nothing is reserved", () => {
    const rest = (price: number, size: number, moveBps?: number) =>
      evaluateOrder(
        order({ orderType: 0, priceX18: x(price), amountX18: x(size) }),
        ctx({ vault: { maxLeverageX100: 5000 }, market: moveBps === undefined ? {} : { moveBps } }),
        L,
      ).violations.map((v) => v.code);
    assert.deepEqual(rest(1000, 100), []);
    assert.ok(rest(1000, 101).includes("COST_BUDGET_24H"));
    assert.deepEqual(rest(1000, 150, 3), []);
    assert.ok(rest(1000, 50, 80).includes("COST_BUDGET_24H"));
    assert.deepEqual(rest(990, 150), []);
  });
  it("no cap on resting orders and an hour of life by default; the cap is a setting", () => {
    assert.equal(L.maxRestingX100, 0);
    assert.equal(L.maxOrderTtlSec, 3600);
    const c = ctx({
        vault: { maxLeverageX100: 5000 },
        account: {
          openOrders: [{ digest: "a", productId: 2, amountX18: x(100), priceX18: x(990), reduceOnly: false }],
        },
      }),
      o = order({ orderType: 0, priceX18: x(990), amountX18: x(20) });
    assert.equal(evaluateOrder(o, c, L).ok, true);
    assert.ok(
      evaluateOrder(o, c, { ...L, maxRestingX100: 500 }).violations.some(
        (v) => v.code === "RESTING_NOTIONAL",
      ),
    );
  });
});

describe("archive down, gateway fine", () => {
  it("resting orders are pulled, the position is closed at the tight band, epochs settle, new risk is refused", async () => {
    const r = rig();
    await r.tick();
    assert.equal(await refusedBy(r, { orderType: 0, priceX18: x(1000), amountX18: x(20) }), null);
    r.advance(20_000);
    await r.tick();
    r.nado.realBook = true;
    r.nado.position = x(10);
    r.nado.vQuote = -x(10_000);
    r.nado.archiveDown = true;
    r.nado.oracle = x(990);
    levels(r, [[4, 200]]);
    r.chain.snap.status = "Closing";
    r.chain.snap.pendingRedeemShares = 10n ** 21n;
    for (let i = 0; i < 24 && (r.nado.position > 0n || !r.chain.sent.length); i++) {
      await r.keeper.tick();
      r.advance(5000);
    }
    assert.equal(r.nado.orders.length, 0);
    assert.equal(r.nado.position, 0n);
    assert.ok(r.chain.sent.some((c) => c.fn === "settle"));
    assert.ok(alerts(r).includes("ARCHIVE_DOWN"));
    assert.ok(r.keeper.lastError);
    for (const e of r.nado.executes.filter((e) => e.kind === "place_order").slice(1))
      assert.ok(BigInt((e.body.order as any).priceX18) >= x(989), "never worse than 10 bps");
  });
  it("new risk stays blocked until it answers again", async () => {
    const r = rig();
    await r.tick();
    r.nado.archiveDown = true;
    r.advance(5000);
    await r.keeper.tick();
    await assert.rejects(r.submit(), code("DATA_UNAVAILABLE"));
    r.advance(20_000);
    await r.keeper.tick();
    assert.equal(r.service.archiveDown(), true);
    r.nado.archiveDown = false;
    r.advance(11_000);
    await r.tick();
    assert.equal(r.service.archiveDown(), false);
    assert.ok((await r.submit()).accepted);
  });
});

describe("counterparty detector", () => {
  const f = (cost: number, counterparty: string | null = "0xevil", notionalX18 = x(60_000)): Fill => ({
      productId: 2,
      counterparty,
      notionalX18,
      costX18: x(cost),
    }),
    look = (fills: Fill[], share = 0) =>
      analyseCounterparties(fills, x(20_000), new Set(), { shareBps: () => share }, L);
  it("one wallet that hardly trades elsewhere is stopped at its own threshold, however few the fills", () => {
    assert.equal(look([f(200), f(200), f(200)])[0]?.severity, "halt");
    assert.equal(look([f(100)])[0]?.severity, "halt");
    assert.deepEqual(look([f(99)]), []);
  });
  it("a market maker is not", () => assert.deepEqual(look([f(200), f(200), f(200)], 4000), []));
  it("losses to accounts Nado does not name are reported", () =>
    assert.deepEqual(
      look([f(200, null)]).map((z) => z.severity),
      ["alert"],
    ));
});

describe("deposits", () => {
  it("are refused while anything is wrong with the vault or the platform, with every reason", async () => {
    const r = rig();
    await r.tick();
    const h = await http(r),
      get = async () => (await h.get(`/vaults/${VAULT}`)).body;
    assert.equal((await get()).refuseDeposits, false);
    r.db.patchVault(VAULT, { cp_flag: 1, admin_halt: 1, foreign_flag: 1 });
    r.db.setKv("kill", JSON.stringify({ reason: "x", since: 1 }));
    r.service.cache.get(VAULT)!.hasIsolated = true;
    const v = await get();
    assert.equal(v.refuseDeposits, true);
    assert.deepEqual(
      v.refuseDepositsReasons.map((x: any) => x.code),
      ["KILL_SWITCH", "ADMIN_HALT", "COUNTERPARTY", "NOT_TRADED_FROM_RELAY", "ISOLATED_POSITION"],
    );
  });
});

describe("funding", () => {
  const long = { positions: [{ productId: 2, amountX18: x(60), vQuoteX18: x(-60_000) }] };
  it("an expensive rate on a position that is already open stops new risk", () => {
    const m = computeMode(ctx({ market: { fundingRate24h: 0.02 }, account: long }), L);
    assert.equal(m.mode, "reduce_only");
    assert.equal(m.reasons[0]!.code, "FUNDING_AGAINST");
    assert.equal(computeMode(ctx({ market: { fundingRate24h: -0.02 }, account: long }), L).mode, "normal");
  });
  it("what was paid within a day counts even after the rate has gone back", () => {
    const m = (paid: number) =>
      computeMode(ctx({ history: { fundingPaid24hX18: x(paid) }, account: long }), L);
    assert.equal(m(99).mode, "normal");
    assert.equal(m(100).reasons[0]!.code, "FUNDING_PAID");
  });
  it("the keeper adds it up while the position is held", async () => {
    const r = await holding(50);
    levels(r, [
      [1, 500],
      [5, 500],
    ]);
    hook(r, (u) =>
      u.endsWith("/v2/contracts")
        ? { b: { product_id: 2, quote_volume: 5e7, open_interest_usd: 1e7, funding_rate: 0.0024 } }
        : undefined,
    );
    for (let i = 0; i < 61; i++) {
      (r.client.budget as any).log = [];
      await r.tick();
      r.advance(60_000);
    }
    const paid = $(r.service.history(r.service.vault(VAULT), r.chain.snap).fundingPaid24hX18);
    assert.ok(paid > 4.8 && paid < 5.2, `${paid}`); // 0.24% a day of $50,000 is $5 an hour
  });
  it("closing such a position is a setting", async () => {
    const at = async (bps: number) => {
      const r = rig({ env: { RISK_LIMITS_JSON: JSON.stringify({ fundingCloseDayBps: bps }) } });
      r.nado.position = x(10);
      r.nado.vQuote = -x(10_000);
      r.db.setPosition(VAULT, 2, x(10));
      r.db.addFunding(VAULT, 2, Math.floor(Date.now() / 1000), x(150));
      await run(r, 60);
      return r.nado.position;
    };
    assert.equal(await at(0), x(10));
    assert.equal(await at(70), 0n);
  });
});

describe("other rules", () => {
  it("one product of an unknown type is left out, the others are not affected", () => {
    const btc = {
      type: "perp",
      product_id: 2,
      symbol: "BTC-PERP",
      price_increment_x18: "1",
      size_increment: "1",
      min_size: "1",
      taker_fee_rate_x18: "1",
      trading_status: "live",
    };
    assert.deepEqual(
      parseSymbols({ a: { type: "spread", product_id: 999, symbol: "BTC-SPREAD" }, b: btc }).map(
        (s) => s.productId,
      ),
      [2],
    );
    assert.throws(() => parseSymbols({ a: { type: "spread" } }));
    assert.throws(() => parseMatches({}));
  });
  it("cancel-all is limited per vault; single cancels and the relay's own are not in its way", async () => {
    const r = rig();
    await r.tick();
    const cancel = async (digests: `0x${string}`[]) => {
      const c = {
        vault: VAULT,
        digests,
        nonce: ++an,
        deadline: BigInt(Math.floor(r.service.now() / 1000) + 30),
      };
      return r.service.submitCancel(
        c,
        await r.trader.signTypedData(cancelIntentData(57073, r.cfg.factory, c)),
      );
    };
    const o = await r.submit({ orderType: 0, priceX18: x(999), amountX18: x(1) });
    assert.ok(o.accepted);
    let sent = 0,
      refused = 0;
    for (let n = 0; n < 20; n++)
      await cancel([]).then(
        () => sent++,
        (e) => {
          assert.equal(e.code, "RATE_LIMITED");
          refused++;
        },
      );
    assert.deepEqual([sent, refused], [1, 19]);
    const p = await r.submit({ orderType: 0, priceX18: x(999), amountX18: x(1) });
    assert.ok(p.accepted);
    assert.deepEqual(await cancel([p.order.digest as `0x${string}`]), [p.order.digest]);
    await r.submit({ orderType: 0, priceX18: x(999), amountX18: x(1) });
    await act(r, "halt_vault");
    await sleep(50);
    assert.equal(r.nado.orders.length, 0);
    r.advance(10_001);
    await cancel([]);
  });
  it("only the platform's owner can widen an unwind", async () => {
    const r = rig();
    await r.tick();
    const a = {
      action: "widen_unwind_vault",
      vault: VAULT,
      reason: "x",
      nonce: ++an,
      deadline: BigInt(Math.floor(r.service.now() / 1000) + 60),
    } as never;
    await assert.rejects(
      async () =>
        r.service.admin(a, await r.trader.signTypedData(adminActionData(57073, r.cfg.factory, a) as never)),
      code("BAD_SIGNATURE"),
    );
    assert.equal(r.db.vault(VAULT)!.widenAt, 0);
  });
});

describe("the three limits that are off by default", () => {
  it("at 40x a loss counts at the next order, not at the next recorded sample", async () => {
    const r = rig();
    r.chain.snap.maxLeverageX100 = 5000;
    await r.tick();
    r.nado.quote = x(14_300); // 28.5% down with a stop at 30%
    const res = await r.submit({ amountX18: x(1) });
    assert.ok(!res.accepted);
    assert.equal(res.decision.mode, "reduce_only");
    assert.match(res.decision.violations[0]!.message, /Drawdown/);
  });
  it("high fees are reported", async () => {
    const r = rig();
    r.chain.snap.maxLeverageX100 = 5000;
    await r.tick();
    r.db.addFill(VAULT, {
      idx: 1,
      digest: "0xf",
      counterparty: null,
      productId: 2,
      time: Math.floor(r.service.now() / 1000),
      baseX18: 0n,
      quoteX18: 0n,
      feeX18: x(250),
      notionalX18: 0n,
      costX18: 0n,
      isTaker: true,
    });
    r.advance(5000);
    r.nado.position = x(1);
    r.nado.vQuote = -x(1000);
    r.db.setPosition(VAULT, 2, x(1));
    r.advance(31_000);
    await r.tick();
    assert.ok(alerts(r).includes("FEES_HIGH"));
  });
  it("limits that are off are left out of the budgets, not shown as zero", async () => {
    const on = rig({
        env: {
          RISK_LIMITS_JSON: '{"turnover24hX100":2000,"maxDailyLossBps":800,"platformMaxLeverageX100":200}',
        },
      }),
      off = rig();
    await on.tick();
    await off.tick();
    const a = await http(on),
      b = await http(off);
    const x1 = (await a.get(`/vaults/${VAULT}/risk`)).body,
      x2 = (await b.get(`/vaults/${VAULT}/risk`)).body;
    assert.equal(x1.budgets.dailyLossBps.limit, 800);
    assert.equal(x1.maxLeverageX100, 200);
    assert.ok(x1.budgets.turnover24h);
    assert.equal("dailyLossBps" in x2.budgets, false);
    assert.equal("turnover24h" in x2.budgets, false);
    assert.equal(x2.maxLeverageX100, 300);
    assert.equal((await b.get("/markets")).body.markets[0].maxLeverageX100, null);
    assert.equal((await b.get("/config")).body.limits.maxDailyLossBps, null);
  });
});
