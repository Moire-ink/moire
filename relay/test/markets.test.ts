/**
 * Vaults with all of Nado's markets, and what a terminal reads about the past: trades, entry prices, fees,
 * funding, the vault switcher.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { Hex } from "viem";
import { Db, type FillRow } from "../src/db.ts";
import { setLogSink } from "../src/log.ts";
import { NadoClient, inLane } from "../src/nado/client.ts";
import { Pnl } from "../src/pnl.ts";
import { mul } from "../src/units.ts";
import { other, rig, VAULT, type Rig } from "./fake.ts";
import { x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const V = `/v1/vaults/${VAULT}`,
  HOUR = 3_600_000;

const http = async (r: Rig) => {
  const srv = r.api.server();
  await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
  after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return async (p: string, token?: string) => {
    const q = await fetch(base + p, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: q.status, body: (await q.json()) as any };
  };
};

const tokenOf = async (r: Rig): Promise<string> => {
  const m = await r.signed("StreamAccess", {});
  return (await r.sessions.access(m.message, m.signature)).token;
};

const codes = async (r: Rig, over: object): Promise<string[]> => {
  const a = await r.submit(over);
  return a.accepted ? [] : a.decision.violations.map((v) => v.code);
};

const seven = { productId: 7, priceX18: x(10.005), amountX18: x(50) };

/** A vault with all markets; 7 is a liquid second one. */
const whole = async (list = [2, 7], more: Record<number, Parameters<typeof other>[0]> = {}): Promise<Rig> => {
  const r = rig();
  for (const [id, o] of Object.entries({
    7: { symbol: "ETH-PERP", size: x(20_000), volume: 5e7, oi: 5e6 },
    ...more,
  }))
    r.nado.others.set(Number(id), other(o));
  r.chain.snap.allMarkets = true;
  r.chain.snap.allowedProducts = list;
  await r.tick();
  return r;
};

describe("a vault with all markets", () => {
  it("trades any of them; the list always comes spelled out from the chain", async () => {
    const r = await whole(),
      get = await http(r);
    assert.deepEqual(await codes(r, seven), []);
    assert.deepEqual(await codes(r, { amountX18: x(1) }), []);
    assert.deepEqual((await get(V)).body.markets, { all: true, products: [2, 7] });
    assert.deepEqual((await get(`${V}/allowance`)).body.markets.map((m: any) => m.productId).sort(), [2, 7]);
    assert.equal((await get(`${V}/allowance?products=7`)).status, 200);
    assert.equal((await get(`${V}/allowance?products=9`)).status, 400);
  });
  it("a market listed later: not before the chain shows it, then by itself", async () => {
    const r = await whole();
    r.nado.others.set(9, other({ symbol: "NEW-PERP", size: x(20_000), volume: 5e7, oi: 5e6 }));
    r.advance(31_000);
    await r.tick();
    assert.ok((await codes(r, { ...seven, productId: 9 })).includes("MARKET_NOT_ALLOWED"));
    r.chain.snap.allowedProducts = [2, 7, 9];
    r.advance(61_000);
    await r.tick();
    await r.tick();
    assert.deepEqual(await codes(r, { ...seven, productId: 9 }), []);
  });
  it("an empty list is nothing, also beside `all`", async () => {
    for (const all of [true, false]) {
      const r = await whole([]);
      r.chain.snap.allMarkets = all;
      await r.tick();
      const get = await http(r);
      assert.ok((await codes(r, {})).includes("MARKET_NOT_ALLOWED"));
      assert.deepEqual((await get(`${V}/allowance`)).body.markets, []);
      assert.equal((await get(`${V}/allowance?products=2`)).status, 400);
    }
  });
  it("an unreadable chain: the last list for two minutes, then no orders at all, and never `all`", async () => {
    const r = await whole([2]);
    r.chain.down = true;
    r.advance(31_000);
    await r.keeper.tick();
    assert.ok((await codes(r, seven)).includes("MARKET_NOT_ALLOWED"));
    r.advance(121_000);
    await assert.rejects(r.submit(seven));
    await assert.rejects(r.submit({ amountX18: x(1) }));
  });
  it("a chain list with something the gateway does not serve asks nobody about it", async () => {
    const r = await whole([2, 7, 55]);
    assert.equal(r.service.mayTrade(VAULT, 55), false);
    assert.deepEqual([...r.service.marketsOf(VAULT)].sort(), [2, 7]);
    await assert.rejects(
      r.submit({ ...seven, productId: 55 }).then((a) => {
        if (!a.accepted) throw new Error("refused");
      }),
    );
  });
  it("90 markets cost the keeper no more than ten at a time, and each gets its turn", async () => {
    const ids = Array.from({ length: 90 }, (_, i) => 100 + i),
      r = await whole([2, 7, ...ids], Object.fromEntries(ids.map((id) => [id, { symbol: `M${id}-PERP` }])));
    const asked: number[][] = [],
      real = r.client.openOrders.bind(r.client);
    (r.client as unknown as { openOrders: unknown }).openOrders = (s: Hex, p: number[]) => {
      asked.push(p);
      return real(s, p);
    };
    for (let i = 0; i < 12; i++) {
      (r.client.budget as unknown as { log: unknown[] }).log = [];
      r.advance(61_000);
      await r.tick();
    }
    assert.ok(
      asked.every((p) => p.length <= 12),
      String(Math.max(...asked.map((p) => p.length))),
    );
    assert.equal(new Set(asked.flat()).size, 92);
  });
  it("orders in a market that left the list can be closed, not opened", async () => {
    const r = await whole();
    assert.deepEqual(await codes(r, seven), []);
    r.advance(5000);
    await r.tick();
    r.chain.snap.allMarkets = false;
    r.chain.snap.allowedProducts = [2];
    r.advance(61_000);
    await r.tick();
    assert.ok((await codes(r, seven)).includes("MARKET_NOT_ALLOWED"));
    assert.deepEqual(await codes(r, { ...seven, isBuy: false, reduceOnly: true, priceX18: x(9.995) }), []);
  });
});

describe("markets a vault may be in at the same time", () => {
  const LIM = { env: { RISK_LIMITS_JSON: JSON.stringify({ maxOpenMarkets: 2 }) } },
    big = { size: x(20_000), volume: 5e7, oi: 5e6 },
    inn = (id: number, over: object = {}) => ({ ...seven, productId: id, ...over });
  const start = async (): Promise<Rig> => {
    const r = rig(LIM);
    for (const id of [7, 8, 9]) r.nado.others.set(id, other({ symbol: `M${id}-PERP`, ...big }));
    r.chain.snap.allMarkets = true;
    r.chain.snap.allowedProducts = [2, 7, 8, 9];
    await r.tick();
    return r;
  };
  const entry = (r: Rig, id: number) =>
      r.signed("ConditionalIntent", {
        productId: id,
        isBuy: true,
        reduceOnly: false,
        triggerPriceX18: x(11),
        triggerAbove: true,
        trailBps: 0,
        trailX18: 0n,
        amountX18: x(50),
        shareBps: 0,
        limitPriceX18: 0n,
        slippageBps: 20,
        attachedTo: `0x${"0".repeat(64)}` as Hex,
        expiration: BigInt(Math.floor(r.service.now() / 1000) + 3600),
      }),
    rest = { orderType: 0, priceX18: x(9.99) };
  it("50 by default; positions count, one more is refused, the same market and closing are not", async () => {
    assert.equal(rig().cfg.limits.maxOpenMarkets, 50);
    const r = await start();
    assert.deepEqual(await codes(r, { amountX18: x(1) }), []);
    assert.deepEqual(await codes(r, inn(7)), []);
    r.advance(3000);
    await r.tick();
    assert.deepEqual(await codes(r, inn(8)), ["OPEN_MARKET_COUNT"]);
    assert.deepEqual(await codes(r, inn(7)), []);
    assert.deepEqual(
      await codes(r, { amountX18: x(1), isBuy: false, reduceOnly: true, priceX18: x(999.5) }),
      [],
    );
    r.advance(3000);
    await r.tick();
    assert.deepEqual(await codes(r, inn(8)), [], "one was closed, so there is room");
  });
  it("resting orders and orders without an answer count, reduce-only ones do not make a market", async () => {
    const r = await start();
    assert.deepEqual(await codes(r, inn(7, rest)), []);
    r.nado.next = "processed_no_answer";
    await r.submit(inn(8, rest));
    assert.deepEqual(await codes(r, inn(9, rest)), ["OPEN_MARKET_COUNT"]);
    assert.deepEqual(await codes(r, inn(9)), ["OPEN_MARKET_COUNT"]);
  });
  it("stop entries count and are counted; one that fires is let through by its own place", async () => {
    const r = await start(),
      a = await entry(r, 7),
      b = await entry(r, 8),
      c = await entry(r, 9);
    await r.triggers.armConditional(a.message, a.signature);
    await r.triggers.armConditional(b.message, b.signature);
    await assert.rejects(r.triggers.armConditional(c.message, c.signature), { code: "OPEN_MARKET_COUNT" });
    assert.deepEqual(await codes(r, inn(9)), ["OPEN_MARKET_COUNT"]);
    r.nado.others.get(7)!.oracle = x(11);
    r.advance(2000);
    await r.triggers.tick();
    await r.triggers.idle();
    assert.equal(
      r.db.trigger(r.db.ordersOfTrigger(r.db.pastTriggers(VAULT, 9)[0]!.id)[0]!.triggerId!)!.status,
      "done",
    );
    await r.triggers.cancel(
      VAULT,
      r.db.liveTriggers(VAULT).map((t) => t.id),
      "test",
    );
    r.advance(3000);
    await r.tick();
    assert.deepEqual(await codes(r, inn(9)), []);
  });
  it("a vault that is over it already can close and keep trading where it is", async () => {
    const r = await start();
    for (const id of [7, 8, 9]) {
      r.nado.others.get(id)!.position = x(50);
      r.nado.others.get(id)!.vQuote = -x(500);
    }
    r.nado.position = x(1);
    r.nado.vQuote = -x(1000);
    r.db.patchVault(VAULT, { rebase: 1 });
    r.advance(3000);
    await r.tick();
    assert.deepEqual(await codes(r, inn(9)), []);
    assert.deepEqual(await codes(r, inn(8, { isBuy: false, reduceOnly: true, priceX18: x(9.995) })), []);
  });
});

describe("average price and profit from the vault's own trades", () => {
  let n = 0;
  const fill = (base: number, price: number, fee = 1, over: Partial<FillRow> = {}): FillRow => {
    const b = x(base);
    return {
      idx: ++n,
      digest: "0x1",
      counterparty: null,
      productId: 2,
      time: n,
      baseX18: b,
      quoteX18: -mul(b, x(price)) - x(fee),
      feeX18: x(fee),
      notionalX18: 0n,
      costX18: 0n,
      isTaker: true,
      ...over,
    };
  };
  const run = (...f: FillRow[]) => {
      const db = new Db(":memory:"),
        p = new Pnl(db);
      for (const q of f) {
        db.addFill(VAULT, q);
        p.of(VAULT);
      }
      return { db, p, b: p.of(VAULT) };
    },
    $ = (v: bigint) => Number(v) / 1e18;
  it("added to, taken from, closed", () => {
    const a = fill(1, 100),
      b = fill(1, 200),
      c = fill(-0.5, 250),
      d = fill(-1.5, 100),
      one = run(a, b, c),
      o = one.b.open.get(2)!;
    assert.equal($(o.entryQuoteX18) / -$(o.amountX18), 150);
    assert.deepEqual([$(o.realizedX18), $(o.feesX18), o.openedAt], [50, 3, a.time]);
    const all = run(a, b, c, d);
    assert.equal(all.b.open.size, 0);
    assert.equal(
      $(all.b.closes.reduce((t, q) => t + q.realizedX18 - q.feeX18, 0n)),
      100 * -1 - 200 + 125 + 150 - 4,
    );
  });
  it("a short, turned round in one trade: the new side starts afresh", () => {
    const a = fill(-2, 100, 2),
      b = fill(3, 90, 3),
      o = run(a, b).b.open.get(2)!;
    assert.deepEqual(
      [$(o.amountX18), $(o.entryQuoteX18), $(o.realizedX18), $(o.feesX18), o.openedAt],
      [1, -90, 0, 1, b.time],
    );
    assert.equal($(run(a, b).b.closes[1]!.realizedX18), 20);
  });
  it("a trade that arrives late is put where it belongs", () => {
    const a = fill(1, 100),
      b = fill(1, 200),
      c = fill(-1, 300),
      late = run(a, c, b),
      right = run(a, b, c);
    assert.deepEqual(late.b.open, right.b.open);
    assert.deepEqual(late.b.closes, right.b.closes);
  });
  it("adds up to Nado's own balance", () => {
    let s = 7;
    const rnd = () => (s = (s * 48271) % 2147483647) / 2147483647,
      f = Array.from({ length: 200 }, () =>
        fill(Math.round((rnd() - 0.5) * 20) || 1, 100 + Math.round(rnd() * 50), 0),
      ),
      r = run(...f),
      base = f.reduce((t, q) => t + q.baseX18, 0n),
      quote = f.reduce((t, q) => t + q.quoteX18, 0n),
      o = r.b.open.get(2);
    assert.equal(o?.amountX18 ?? 0n, base);
    const got = r.b.closes.reduce((t, q) => t + q.realizedX18, 0n) + (o?.entryQuoteX18 ?? 0n),
      off = got - quote;
    assert.ok(off < 1000n && off > -1000n, String(off));
  });
  it("a loss that is still open counts, a missing price is no answer", () => {
    const { p } = run(fill(1, 100, 1));
    assert.deepEqual(
      p.lossSince(VAULT, new Set([2]), [0, 1e9], () => x(60)),
      [x(41), x(40)],
    );
    assert.equal(
      p.lossSince(VAULT, new Set([2]), [0], () => null),
      null,
    );
    assert.deepEqual(
      p.lossSince(VAULT, new Set([4]), [0], () => null),
      [0n],
    );
  });
});

describe("over HTTP", () => {
  it("positions carry the plain entry price, profit, fees and funding; nothing while the figures do not add up", async () => {
    const r = await whole(),
      get = await http(r);
    await r.submit({ ...seven });
    r.advance(5000);
    await r.tick();
    await r.submit({ ...seven, amountX18: x(20), isBuy: false, reduceOnly: true, priceX18: x(9.995) });
    r.nado.funding = [
      {
        product_id: 7,
        idx: "9",
        timestamp: String(Math.floor(r.service.now() / 1000) + 1),
        amount: x(-3).toString(),
      },
      { product_id: 7, idx: "8", timestamp: "5", amount: x(-99).toString() },
    ];
    r.advance(700_000);
    await r.tick();
    const p = (await get(`${V}/positions`)).body.positions.find((q: any) => q.productId === 7);
    assert.equal(p.avgEntryPriceX18, x(10.001).toString());
    assert.equal(BigInt(p.realizedPnlX18), mul(x(20), x(9.999)) - mul(x(20), x(10.001)));
    assert.ok(BigInt(p.feesX18) > 0n && p.openedAt > 0);
    assert.equal(p.fundingPaidX18, x(3).toString(), "only since it was opened");
    assert.notEqual(p.entryPriceX18, p.avgEntryPriceX18);
    r.nado.others.get(7)!.position += x(1);
    r.advance(6000);
    const q = (await get(`${V}/positions`)).body.positions.find((z: any) => z.productId === 7);
    if (q.amountX18 !== p.amountX18)
      assert.deepEqual(
        [q.avgEntryPriceX18, q.realizedPnlX18, q.feesX18, q.fundingPaidX18, q.openedAt],
        [null, null, null, null, null],
      );
  });
  it("past trades: with a token only, page by page without gaps or repeats, also while new ones arrive", async () => {
    const r = await whole(),
      get = await http(r);
    assert.equal((await get(`${V}/fills`)).status, 401);
    const t = await tokenOf(r);
    for (let i = 1; i <= 23; i++)
      r.db.addFill(VAULT, {
        idx: Math.ceil(i / 2),
        digest: `0x${String(i).padStart(64, "0")}`,
        counterparty: "0xsecret",
        productId: i % 3 ? 2 : 7,
        time: i,
        baseX18: x(i % 2 ? 1 : -1),
        quoteX18: x(i % 2 ? -101 : 99),
        feeX18: x(1),
        notionalX18: 0n,
        costX18: 0n,
        isTaker: true,
      });
    const ids: string[] = [];
    let next: string | null = "",
      pages = 0;
    while (next !== null && pages++ < 9) {
      const q: any = (await get(`${V}/fills?limit=5${next && `&before=${next}`}`, t)).body;
      ids.push(...q.fills.map((f: any) => `${f.idx}${f.digest}`));
      next = q.next;
      r.db.addFill(VAULT, {
        idx: 1000 + pages,
        digest: `0x${"f".repeat(64)}`,
        counterparty: null,
        productId: 2,
        time: 99,
        baseX18: x(1),
        quoteX18: -x(1),
        feeX18: 0n,
        notionalX18: 0n,
        costX18: 0n,
        isTaker: true,
      });
    }
    assert.deepEqual([ids.length, new Set(ids).size, pages], [23, 23, 5]);
    const only = (await get(`${V}/fills?productId=7&limit=200`, t)).body.fills;
    assert.ok(
      only.length === 7 &&
        only.every(
          (f: any) =>
            f.productId === 7 &&
            f.symbol === "ETH-PERP" &&
            f.priceX18 === x(100).toString() &&
            !("counterparty" in f),
        ),
    );
    for (const bad of ["before=x", "before=1-0x1", "productId=-1", "productId=a"])
      assert.equal((await get(`${V}/fills?${bad}`, t)).status, 400, bad);
    assert.equal((await get(`${V}/fills`, "nonsense")).status, 401);
  });
  it("a trade leads to its order", async () => {
    const r = await whole(),
      get = await http(r),
      a = await r.submit(seven);
    assert.ok(a.accepted);
    r.advance(5000);
    await r.tick();
    const f = (await get(`${V}/fills`, await tokenOf(r))).body.fills[0];
    assert.deepEqual([f.orderId, f.kind, f.realizedPnlX18], [a.order.id, "order", null]);
  });
  it("what Nado charges the vault, asked once for everybody", async () => {
    const r = await whole(),
      get = await http(r);
    r.nado.rates = { taker: x(0.00015), maker: -x(0.00008) };
    const q = (await get(`${V}/fee-rates`)).body;
    assert.deepEqual(
      q.markets.find((m: any) => m.productId === 7),
      {
        productId: 7,
        symbol: "ETH-PERP",
        takerX18: x(0.00015).toString(),
        makerX18: (-x(0.00008)).toString(),
      },
    );
    assert.equal(q.tier, 0);
    for (let i = 0; i < 5; i++) await get(`${V}/fee-rates`);
    assert.equal(r.nado.queries.filter((z) => z === "fee_rates").length, 1);
  });
  it("the vault switcher: one request, no question to Nado, the session only for the key that has it", async () => {
    const r = await whole(),
      get = await http(r),
      T = `/v1/traders/${r.trader.address}/vaults`,
      k = await r.session();
    await r.submit({ ...seven, amountX18: x(100) });
    r.advance(5000);
    await r.tick();
    const n = r.nado.queries.length,
      a = (await get(`${T}?session=${k.address}`)).body.vaults;
    assert.equal(r.nado.queries.length, n);
    assert.equal(a.length, 1);
    assert.deepEqual(
      [a[0].vault, a[0].mode, a[0].positions, a[0].session.active],
      [VAULT, "normal", 1, true],
    );
    assert.ok(Number(a[0].equityX18) > 1.9e22 && a[0].leverageX100 === 5 && a[0].unrealizedPnlX18 !== null);
    assert.equal((await get(`${T}?session=${VAULT}`)).body.vaults[0].session, null);
    assert.equal("session" in (await get(T)).body.vaults[0], false);
    assert.deepEqual((await get(`/v1/traders/${VAULT}/vaults`)).body.vaults, []);
    assert.equal((await get(`${T}?session=x`)).status, 400);
    r.advance(2 * HOUR);
    assert.equal((await get(`${T}?session=${k.address}`)).body.vaults[0].session.active, false);
  });
  it("before the relay has looked at a vault its figures are unknown, not zero", async () => {
    const r = rig(),
      get = await http(r),
      v = (await get(`/v1/traders/${r.trader.address}/vaults`)).body.vaults[0];
    assert.deepEqual(
      [v.mode, v.equityX18, v.leverageX100, v.unrealizedPnlX18, v.positions],
      [null, null, null, null, null],
    );
  });
});

describe("an answer from Nado that hangs", () => {
  const client = (slow: number[]) => {
    let n = 0;
    const sent: string[] = [];
    return {
      sent,
      c: new NadoClient({
        gateway: "http://g",
        archive: "http://a",
        canExecute: true,
        fetch: (async (u: string) => {
          const k = n++;
          sent.push(u);
          await new Promise((z) => setTimeout(z, slow[k] ?? 0));
          return new Response(JSON.stringify({ status: "success", data: `answer ${k}` }));
        }) as unknown as typeof fetch,
      }),
    };
  };
  it("a question a trader waits for is asked once more, and the first answer counts", async () => {
    const { c, sent } = client([2500, 10]),
      t = performance.now();
    assert.equal(await inLane("trader", () => c.status()), "answer 1");
    assert.ok(performance.now() - t < 2000);
    assert.equal(sent.length, 2);
  });
  it("an instruction is never sent twice", async () => {
    const { c, sent } = client([1200]);
    await inLane("trader", () =>
      (c as unknown as { execute(b: unknown): Promise<unknown> }).execute({ cancel_orders: {} }),
    ).catch(() => undefined);
    assert.equal(sent.length, 1);
  });
  it("not in the keeper's or the public's lane, nor when the answer comes in time", async () => {
    const a = client([1000]);
    assert.equal(await a.c.status(), "answer 0");
    assert.equal(a.sent.length, 1);
    const b = client([20]);
    await inLane("trader", () => b.c.status());
    await new Promise((z) => setTimeout(z, 900));
    assert.equal(b.sent.length, 1);
  });
});
