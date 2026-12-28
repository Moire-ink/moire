/**
 * Limits by the size of a market: which class it is in, what a vault may hold there, and what the
 * counterparty detector measures losses against.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { Db } from "../src/db.ts";
import { setLogSink } from "../src/log.ts";
import { MarketData } from "../src/market.ts";
import { NOTHING } from "../src/messages.ts";
import { analyseCounterparties, type Fill } from "../src/risk/detector.ts";
import { evaluateOrder, marketClass, sizeLimit, staleOrders } from "../src/risk/engine.ts";
import { DEFAULT_LIMITS as L, type Limits } from "../src/risk/limits.ts";
import type { Market, Position } from "../src/risk/types.ts";
import { ApiError } from "../src/service.ts";
import { largeAfter, usual, wholeDays, type Day } from "../src/volumes.ts";
import { other, rig, VAULT, type Rig } from "./fake.ts";
import { account, book, ctx, market, NOW, order, x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const $ = (v: bigint): number => Number(v) / 1e18,
  DAY = 86_400,
  M = 1e6;

const code =
  (c: string) =>
  (e: unknown): boolean => {
    assert.ok(e instanceof ApiError, String(e));
    assert.equal(e.code, c);
    return true;
  };

const days = (v: (number | undefined)[]): Day[] =>
  v.map((n, i): Day => ({ day: 100 + i, volume: (n === undefined ? {} : { 7: n }) as Day["volume"] }));

/** As the relay does it: one day after the other. */
const play = (v: (number | undefined)[], was = false): boolean => {
  let s: ReadonlySet<number> = new Set(was ? [7] : []);
  const all = days(v);
  for (let i = 1; i <= all.length; i++) s = largeAfter(all.slice(Math.max(0, i - 14), i), s, 2 * M, 2000);
  return s.has(7);
};

describe("which markets are large", () => {
  it("needs $2.4M on ten of fourteen days, so weekends without trading do no harm", () => {
    assert.equal(play(Array(14).fill(2.4 * M)), true);
    assert.equal(play(Array(14).fill(2.3 * M)), false);
    assert.equal(play([5, 5, 5, 5, 5, 0, 0, 5, 5, 5, 5, 5, 0, 0].map((n) => n * M)), true);
    assert.equal(play(Array(9).fill(9 * M)), false, "nine days are not enough");
    assert.equal(play(Array(10).fill(9 * M)), true);
    assert.equal(play([]), false);
  });
  it("one day, or a week, of unusual volume changes nothing", () => {
    assert.equal(play([...Array(13).fill(0.5 * M), 500 * M]), false);
    assert.equal(play([...Array(20).fill(0.5 * M), ...Array(9).fill(50 * M)]), false);
  });
  it("around the line it does not go to and fro; when it dries up it is small within four days", () => {
    const wobble = Array.from({ length: 60 }, (_, i) => (i % 2 ? 2.1 : 2.3) * M);
    assert.equal(play(wobble, true), true);
    assert.equal(play(wobble, false), false);
    const big = Array(14).fill(9 * M) as number[];
    assert.equal(play([...big, 0.1 * M, 0.1 * M, 0.1 * M]), true);
    assert.equal(play([...big, 0.1 * M, 0.1 * M, 0.1 * M, 0.1 * M]), false);
    // Seven good days and seven bad ones: both rules could apply, the stricter one does, on every following
    // day.
    let s: ReadonlySet<number> = new Set();
    const v = [...Array(10).fill(3 * M), ...Array(4).fill(0)] as number[];
    for (const n of [12, 13, 14]) s = largeAfter(days(v.slice(0, n)), s, 2 * M, 2000);
    assert.equal(s.has(7), false);
    assert.equal(largeAfter(days(v), s, 2 * M, 2000).has(7), false);
  });
  it("whole days come out of running totals; a gap is spread, a market that was not listed yet has none", () => {
    const at = (day: number, v: Record<number, number>) => ({
      time: (day + 1) * DAY - 2,
      volume: new Map(Object.entries(v).map(([id, n]) => [Number(id), x(n)])),
    });
    assert.deepEqual(
      wholeDays([
        { time: 105 * DAY + 5000, volume: new Map([[2, x(1e9)]]) },
        at(104, { 2: 700, 7: 40 }),
        at(102, { 2: 300 }),
        at(101, { 2: 100 }),
      ]),
      [
        { day: 102, volume: { 2: 200 } },
        { day: 103, volume: { 2: 200 } },
        { day: 104, volume: { 2: 200 } },
      ],
    );
    assert.equal(usual(days([1, 9, undefined, 5]), 7), 5);
    assert.equal(usual(days([undefined]), 7), null);
  });
  it("what has been learned survives a restart, one request a day is enough, and silence for days makes every market small", async () => {
    const r = rig(),
      store = { t: null as string | null },
      saved = {
        load: () => store.t,
        save: (t: string) => {
          store.t = t;
        },
      },
      line = { volumeX18: x(2 * M), marginBps: 2000 },
      asked = () => r.nado.queries.filter((q) => q === "market_snapshots").length;
    const make = () => new MarketData(r.client, r.service.now, undefined, { line, saved }),
      a = make();
    assert.equal((await a.markets([2])).get(2)!.small, false);
    assert.equal((await a.markets([2])).get(2)!.volumeDayX18, x(5e7));
    assert.equal(asked(), 1);
    const again = make();
    r.nado.queries = [];
    assert.equal((await again.markets([2])).get(2)!.small, false);
    assert.equal(asked(), 0);
    r.advance(DAY * 1000);
    await again.markets([2]);
    await new Promise((z) => setTimeout(z, 20));
    assert.equal(asked(), 1);
    r.nado.daily.set(2, [0]);
    (r.client as unknown as { volumeTotals: unknown }).volumeTotals = async () => {
      throw new Error("down");
    };
    r.advance(2 * DAY * 1000);
    assert.equal((await again.markets([2])).get(2)!.small, false);
    r.advance(2 * DAY * 1000);
    const late = (await again.markets([2])).get(2)!;
    assert.deepEqual([late.small, late.volumeDayX18], [true, null]);
    store.t = "{nonsense";
    assert.equal((await make().markets([2])).get(2)!.small, true);
  });
});

/** $150,000 a day: open to the ordinary rules, but small. */
const small = (over: Partial<Market> = {}): Market =>
  market({
    productId: 7,
    symbol: "SMALL-PERP",
    oracleX18: x(10),
    priceIncrementX18: x(0.0001),
    minNotionalX18: x(100),
    volume24hX18: x(150_000),
    volumeDayX18: x(150_000),
    openInterestX18: x(400_000),
    ...over,
  });

const deep = book(10, 200_000),
  pos7 = (a: number): Position => ({ productId: 7, amountX18: x(a), vQuoteX18: -x(a * 10) }),
  rest = (a: number, digest = "a") => ({
    digest,
    productId: 7,
    amountX18: x(a),
    priceX18: x(10),
    reduceOnly: false,
  });

const ask = (o: Parameters<typeof order>[0], c: Parameters<typeof ctx>[0] = {}, l: Limits = L): string[] =>
  evaluateOrder(
    order({ productId: 7, priceX18: x(o?.isBuy === false ? 9.995 : 10.005), ...o }),
    ctx({ markets: [small()], book: deep, vault: { allowedProducts: [7, 8, 9] }, ...c }),
    l,
  ).violations.map((v) => v.code);

describe("a small market: a quarter of equity", () => {
  it("$5,000 of $20,000 passes, one step more does not, either way; a large market is as before", () => {
    for (const isBuy of [true, false]) {
      assert.deepEqual(ask({ isBuy, amountX18: x(500) }), []);
      assert.deepEqual(ask({ isBuy, amountX18: x(500.001) }), ["SMALL_MARKET_LIMIT"]);
    }
    assert.deepEqual(ask({ amountX18: x(2000) }, { markets: [small({ small: false })] }), []);
    assert.deepEqual(ask({ amountX18: x(2000) }, {}, { ...L, smallPositionBps: 0 }), []);
  });
  it("not known to be large is small", () => {
    for (const s of [undefined, true])
      assert.deepEqual(
        ask(
          { amountX18: x(501) },
          { markets: [small({ small: s as boolean, volume24hX18: x(9e9), volumeDayX18: null })] },
        ),
        ["SMALL_MARKET_LIMIT"],
      );
  });
  it("position, resting orders and armed stop entries count together, on the side they add to", () => {
    const o = { amountX18: x(101) },
      pending = [{ id: "t", productId: 7, amountX18: x(400), priceX18: x(11) }];
    assert.deepEqual(ask(o, { account: { positions: [pos7(400)] } }), ["SMALL_MARKET_LIMIT"]);
    assert.deepEqual(ask(o, { account: { openOrders: [rest(400)] } }), ["SMALL_MARKET_LIMIT"]);
    assert.deepEqual(ask(o, { history: { pending } }), ["SMALL_MARKET_LIMIT"]);
    assert.deepEqual(ask({ amountX18: x(100) }, { history: { pending } }), []);
    assert.deepEqual(ask({ ...o, isBuy: false }, { history: { pending } }), [], "the other side");
    assert.deepEqual(
      ask(o, { history: { pending: [{ ...pending[0]!, productId: 8 }] } }),
      [],
      "another market",
    );
  });
  it("money that is owed to leavers is not equity", () =>
    assert.deepEqual(ask({ amountX18: x(300) }, { vault: { owedX18: x(10_000), allowedProducts: [7] } }), [
      "SMALL_MARKET_LIMIT",
    ]));
  it("beyond the limit: reducing always passes, adding never", () => {
    const over = { account: { positions: [pos7(900)] } };
    assert.deepEqual(ask({ isBuy: false, reduceOnly: true, amountX18: x(900) }, over), []);
    assert.deepEqual(ask({ isBuy: false, reduceOnly: true, amountX18: x(1) }, over), []);
    assert.deepEqual(ask({ amountX18: x(10) }, over), ["SMALL_MARKET_LIMIT"]);
    assert.deepEqual(ask({ isBuy: false, amountX18: x(900) }, over), [], "a sale at the market");
    assert.deepEqual(
      ask({ isBuy: false, amountX18: x(1401) }, over),
      ["SMALL_MARKET_LIMIT"],
      "turned round it is beyond on the other side",
    );
  });
  it("sell orders that rest against a position cannot become a larger short once it is closed", () => {
    const long = { positions: [pos7(500)] },
      s = { isBuy: false, orderType: 0 as const, priceX18: x(10.01), amountX18: x(500) };
    assert.deepEqual(ask(s, { account: long }), []);
    assert.deepEqual(
      ask(
        { ...s, amountX18: x(20) },
        { account: { ...long, openOrders: [{ ...rest(-500), priceX18: x(10.02) }] } },
      ),
      ["SMALL_MARKET_LIMIT"],
    );
  });
  it("a vault whose quarter is less than Nado's smallest order is told so", () => {
    const poor = (e: number) => ({
      account: { equityX18: x(e), maintHealthX18: x(e), initHealthX18: x(e), withdrawableX18: x(e) },
    });
    assert.deepEqual(ask({ amountX18: x(11) }, poor(390)), ["VAULT_TOO_SMALL_FOR_MARKET"]);
    assert.deepEqual(ask({ amountX18: x(10.1), priceX18: x(10) }, poor(410)), []);
  });
});

describe("thin markets: 1% each, 3% together", () => {
  const thin = (id = 7, over: Partial<Market> = {}): Market =>
      small({ productId: id, volume24hX18: x(80_000), volumeDayX18: x(80_000), ...over }),
    h = (products: number[] = []) => ({ thin: { products: new Set(products), loss: [0n, 0n, 0n] as const } });
  const eq = (e: number) => ({
    equityX18: x(e),
    maintHealthX18: x(e),
    initHealthX18: x(e),
    withdrawableX18: x(e),
  });
  it("a vault of $9,000 cannot take part, and the reason says from when on it can", () => {
    const d = (e: number, a = 10) =>
      evaluateOrder(
        order({ productId: 7, priceX18: x(10.001), amountX18: x(a) }),
        ctx({ markets: [thin()], book: deep, vault: { allowedProducts: [7] }, account: eq(e), history: h() }),
        L,
      ).violations;
    assert.deepEqual(
      d(9000).map((v) => v.code),
      ["VAULT_TOO_SMALL_FOR_MARKET"],
    );
    assert.match(
      d(9000)[0]!.message,
      /1% of the vault's equity, \$90.*smallest order here is \$100.*about \$10,?000/,
    );
    assert.deepEqual(d(10_010), []);
  });
  it("a good day does not open a market that is thin on others", () => {
    const m = thin(7, { volume24hX18: x(900_000), volumeDayX18: x(20_000) });
    assert.equal(marketClass(m, deep, NOW, L), "thin");
    assert.deepEqual(ask({ priceX18: x(10.001), amountX18: x(30) }, { markets: [m], history: h() }), [
      "THIN_POSITION",
    ]);
    assert.equal(
      marketClass(m, deep, NOW, { ...L, thinMarkets: 0 }),
      "small",
      "switched off, nothing is stricter than before",
    );
    assert.equal(marketClass({ ...m, volumeDayX18: null }, deep, NOW, L), "small");
  });
  it("together: markets never traded while thin count too, grown ones at most like a thin one", () => {
    const three = [8, 9, 10],
      at = (n: number) => three.map((id) => ({ productId: id, amountX18: x(n), vQuoteX18: -x(n * 10) })),
      o = { priceX18: x(10.001), amountX18: x(10) };
    assert.deepEqual(
      ask(o, {
        markets: [thin(), ...three.map((id) => thin(id))],
        account: { positions: at(20) },
        history: h(),
      }),
      ["THIN_TOTAL"],
    );
    assert.deepEqual(
      ask(o, {
        markets: [thin(), ...three.map((id) => thin(id))],
        account: { positions: at(16) },
        history: h(),
      }),
      [],
    );
    const grown = three.map((id) => small({ productId: id }));
    assert.deepEqual(
      ask(o, { markets: [thin(), ...grown], account: { positions: at(400) }, history: h() }),
      [],
    );
    assert.deepEqual(
      ask(o, { markets: [thin(), ...grown], account: { positions: at(400) }, history: h([8, 9]) }),
      [],
    );
    assert.deepEqual(
      ask(o, { markets: [thin(), ...grown], account: { positions: at(400) }, history: h(three) }),
      ["THIN_TOTAL"],
    );
    assert.deepEqual(
      ask(
        { ...o, amountX18: x(20) },
        {
          markets: [thin()],
          history: { ...h([8]), pending: [{ id: "t", productId: 8, amountX18: x(50), priceX18: x(10) }] },
        },
      ),
      [],
      "an armed entry in a market whose price is not at hand",
    );
  });
  it("markets closed for another reason stay closed", () => {
    for (const over of [
      { tradingStatus: "reduce_only" },
      { isolatedOnly: true },
      { assetClass: "unsupported" as const },
      { assetClass: "us_equity" as const, venueSessionOpen: false },
    ])
      assert.ok(
        ask({ priceX18: x(10.001), amountX18: x(15) }, { markets: [thin(7, over)], history: h() }).some((c) =>
          c.startsWith("MARKET_"),
        ),
      );
  });
});

describe("over the limit: what rests", () => {
  const pulled = (
    m: Market,
    orders: object[],
    positions: Position[] = [],
    b = deep,
    over: object = {},
  ): string[] =>
    staleOrders(
      ctx({
        markets: [m],
        vault: { allowedProducts: [7] },
        account: { positions, openOrders: orders as never, ...over },
      }),
      new Map([[7, b]]),
      L,
    ).map((o) => o.digest);
  it("orders beyond it go, the first ones stay while they fit; what reduces stays", () => {
    assert.deepEqual(pulled(small(), [rest(300, "a"), rest(200, "b")]), []);
    assert.deepEqual(pulled(small(), [rest(300, "a"), rest(300, "b"), rest(200, "c")]), ["b"]);
    assert.deepEqual(pulled(small(), [rest(100)], [pos7(900)]), ["a"]);
    assert.deepEqual(pulled(small(), [rest(-500)], [pos7(900)]), []);
    assert.deepEqual(pulled(small({ small: false }), [rest(900)]), []);
  });
  it("not for a price that moved a little, nor for a volume that is not known at the moment", () => {
    assert.deepEqual(pulled(small({ oracleX18: x(10.005) }), [rest(545)]), []);
    assert.deepEqual(pulled(small(), [rest(560)]), ["a"]);
    assert.deepEqual(pulled(small({ volumeDayX18: null, small: true }), [rest(900)]), []);
  });
  it("a market that became thin: beyond 1%, but only when it is well below the lines", () => {
    const t = (v: number) => small({ volume24hX18: x(v), volumeDayX18: x(v) });
    assert.deepEqual(pulled(t(90_000), [rest(400)]), []);
    assert.deepEqual(pulled(t(70_000), [rest(400)]), ["a"]);
    assert.deepEqual(pulled(t(70_000), [rest(20)]), []);
    assert.deepEqual(pulled(t(70_000), [rest(20)], [pos7(300)]), ["a"]);
  });
  it("the figures for the terminal", () => {
    const c = ctx({
        markets: [small()],
        account: { positions: [pos7(200)], openOrders: [rest(100)] },
        history: { pending: [{ id: "t", productId: 7, amountX18: -x(250), priceX18: x(9) }] },
      }),
      s = sizeLimit(c, small(), deep, L);
    assert.deepEqual(
      [
        s.class,
        s.limitBps,
        $(s.limitX18!),
        s.limitedBy,
        $(s.longX18),
        $(s.shortX18),
        $(s.leftBuyX18!),
        $(s.leftSellX18!),
        s.thinTotal,
        s.minEquityX18,
      ],
      ["small", 2500, 5000, "equity", 3000, 500, 2000, 4500, null, null],
    );
    const large = sizeLimit(c, small({ small: false }), deep, L);
    assert.deepEqual([large.class, large.limitX18, large.leftBuyX18], ["large", null, null]);
    const t = sizeLimit(
      ctx({ markets: [small({ volume24hX18: x(80_000) })], account: { positions: [pos7(5)] } }),
      small({ volume24hX18: x(80_000) }),
      deep,
      L,
    );
    assert.deepEqual(
      [
        t.class,
        $(t.limitX18!),
        $(t.thinTotal!.usedX18),
        $(t.thinTotal!.limitX18),
        $(t.leftBuyX18!),
        $(t.leftSellX18!),
      ],
      ["thin", 200, 50, 600, 150, 250],
    );
    assert.equal(
      sizeLimit(
        ctx({ markets: [small()], account: account({ equityX18: x(300) }) as never }),
        small(),
        deep,
        L,
      ).minEquityX18,
      x(400),
    );
  });
});

describe("through the whole relay", () => {
  const start = async (): Promise<Rig> => {
    const r = rig();
    r.nado.others.set(7, other({ volume: 150_000, oi: 400_000, size: x(20_000) }));
    r.chain.snap.allowedProducts = [2, 7];
    await r.tick();
    return r;
  };
  const turn = async (r: Rig, ms = 5000): Promise<void> => {
    r.advance(ms);
    (r.client.budget as unknown as { log: unknown[] }).log = [];
    await r.tick();
  };
  const why = (a: Awaited<ReturnType<Rig["submit"]>>): string[] =>
    a.accepted ? [] : a.decision.violations.map((v) => v.code);
  const buy = async (r: Rig, amount: number, over: object = {}): Promise<string[]> =>
    why(await r.submit({ productId: 7, priceX18: x(10.005), amountX18: x(amount), ...over }));
  const bid = (r: Rig, amount: number, price = 9.99): Promise<string[]> =>
    buy(r, amount, {
      orderType: 0,
      priceX18: x(price),
      expiration: BigInt(Math.floor(r.service.now() / 1000)) + 600n,
    });
  const cond = async (r: Rig, over: object = {}) => {
    const g = await r.signed("ConditionalIntent", {
      productId: 7,
      isBuy: true,
      reduceOnly: false,
      triggerPriceX18: x(10.1),
      triggerAbove: true,
      trailBps: 0,
      trailX18: 0n,
      amountX18: x(100),
      shareBps: 0,
      limitPriceX18: 0n,
      slippageBps: 20,
      attachedTo: NOTHING,
      expiration: BigInt(Math.floor(r.service.now() / 1000)) + 3600n,
      ...over,
    });
    return r.triggers.armConditional(g.message, g.signature);
  };
  /** Investors take this much out; no loss. */
  const leave = (r: Rig, usd: number): void => {
    r.nado.quote -= x(usd);
    r.chain.snap.nav -= BigInt(usd) * 1_000_000n;
  };
  const value = (r: Rig): number => $(r.nado.others.get(7)!.position) * $(r.nado.others.get(7)!.oracle);

  it("many small orders, one after the other and all at once, end at the same place", async () => {
    const r = await start();
    r.cfg.limits.ordersPerMinute = 100;
    let taken = 0;
    for (let i = 0; i < 7; i++) {
      if (!(await buy(r, 99)).length) taken++;
      await turn(r);
    }
    assert.equal(taken, 5);
    assert.equal(value(r), 4950);
    assert.deepEqual(await buy(r, 11), ["SMALL_MARKET_LIMIT"]);
    const q = await start();
    q.cfg.limits.ordersPerMinute = 100;
    const all = await Promise.allSettled(Array.from({ length: 8 }, () => buy(q, 200)));
    assert.ok(all.filter((a) => a.status === "fulfilled" && !a.value.length).length <= 2);
    await turn(q);
    assert.ok(value(q) <= 5000 && value(q) > 0);
  });
  it("orders at different prices, a ladder, and a mix with the market", async () => {
    const r = await start();
    assert.deepEqual(await bid(r, 200), []);
    assert.deepEqual(await bid(r, 200, 9.98), []);
    assert.deepEqual(await bid(r, 101, 9.97), ["SMALL_MARKET_LIMIT"]);
    assert.deepEqual(await buy(r, 101), ["SMALL_MARKET_LIMIT"]);
    assert.deepEqual(await buy(r, 100), []);
    const q = await start(),
      ladder = async (amount: number) => {
        const g = await q.signed("LadderIntent", {
          productId: 7,
          isBuy: true,
          fromPriceX18: x(9.99),
          toPriceX18: x(9.95),
          count: 5,
          amountX18: x(amount),
          sizing: 0,
          orderType: 0,
          expiration: BigInt(Math.floor(q.service.now() / 1000)) + 600n,
        });
        return q.service.submitLadder(g.message, g.signature);
      };
    const no = await ladder(505);
    assert.ok(!no.accepted);
    assert.deepEqual(
      no.decision.violations.map((v) => v.code),
      ["SMALL_MARKET_LIMIT"],
    );
    assert.equal(q.nado.orders.length, 0);
    assert.ok((await ladder(500)).accepted);
  });
  it("stop entries: refused beyond it when they are left, counted for other orders, and a batch that fires at once stays within it", async () => {
    const r = await start();
    for (const n of [1, 2, 3]) await cond(r, { amountX18: x(150), triggerPriceX18: x(10 + n / 10) });
    await assert.rejects(cond(r), code("SMALL_MARKET_LIMIT"));
    assert.deepEqual(await buy(r, 60), ["SMALL_MARKET_LIMIT"]);
    assert.deepEqual(await buy(r, 40), []);
    await turn(r);
    const armed = r.db.liveTriggers(VAULT)[0]!,
      edit = async (amount: number) => {
        const g = await r.signed("TriggerEdit", {
          id: armed.id,
          triggerPriceX18: armed.priceX18,
          trailBps: 0,
          trailX18: 0n,
          amountX18: x(amount),
          shareBps: 0,
          limitPriceX18: 0n,
          slippageBps: 20,
          expiration: BigInt(armed.expiration),
        } as never);
        return r.triggers.edit(g.message, g.signature);
      };
    await assert.rejects(edit(170), code("SMALL_MARKET_LIMIT"));
    assert.equal((await edit(155)).amountX18, x(155));
    // The vault shrinks to a half before they fire: all three were fine when they were left.
    leave(r, 10_000);
    await turn(r);
    r.nado.others.get(7)!.oracle = x(10.4);
    for (let k = 0; k < 6; k++) {
      r.advance(6000);
      (r.client.budget as unknown as { log: unknown[] }).log = [];
      await r.triggers.tick();
      await r.triggers.idle();
      await r.tick();
    }
    assert.ok(
      value(r) > 1500 && value(r) <= $(r.nado.equity()) * 0.25,
      `${value(r)} of ${$(r.nado.equity())}`,
    );
    assert.ok(r.db.liveTriggers(VAULT).some((t) => t.reason === "SMALL_MARKET_LIMIT"));
  });
  it("equity is withdrawn: nothing is sold, the resting order goes, nothing can be added, closing works", async () => {
    const r = await start();
    assert.deepEqual(await buy(r, 300), []);
    await turn(r);
    assert.deepEqual(await bid(r, 190), []);
    await turn(r);
    assert.equal(r.nado.orders.length, 1);
    leave(r, 12_000);
    await turn(r);
    await turn(r);
    assert.equal(r.nado.orders.length, 0);
    assert.equal(Math.round(value(r)), 3000);
    assert.deepEqual(await buy(r, 11), ["SMALL_MARKET_LIMIT"]);
    assert.deepEqual(await buy(r, 300, { isBuy: false, reduceOnly: true, priceX18: x(9.995) }), []);
  });
  it("a standing order that was taken away comes back when it fits again", async () => {
    const r = await start(),
      a = await r.submit({
        productId: 7,
        orderType: 0,
        priceX18: x(9.99),
        amountX18: x(400),
        expiration: BigInt(Math.floor(r.service.now() / 1000)) + 86_400n,
      });
    assert.ok(a.accepted && a.order.standingId);
    leave(r, 12_000);
    await turn(r);
    await turn(r);
    assert.equal(r.nado.orders.length, 0);
    const again = async () => {
      r.advance(31_000);
      (r.client.budget as unknown as { log: unknown[] }).log = [];
      await r.tick();
      r.standing.tick();
      await r.standing.idle();
    };
    await again();
    assert.deepEqual(
      [r.db.liveStanding(VAULT)[0]?.status, r.db.liveStanding(VAULT)[0]?.reason],
      ["waiting", "SMALL_MARKET_LIMIT"],
    );
    leave(r, -12_000);
    await again();
    await again();
    assert.equal(r.nado.orders.length, 1);
  });
  it("a day of $90M opens nothing in a market that otherwise trades $150,000; one that always trades $9M is large", async () => {
    const q = rig();
    q.nado.others.set(7, other({ volume: 90_000_000, oi: 50_000_000, size: x(20_000) }));
    q.nado.daily.set(7, Array(30).fill(150_000));
    q.chain.snap.allowedProducts = [2, 7];
    await q.tick();
    assert.deepEqual(await buy(q, 501), ["SMALL_MARKET_LIMIT"]);
    const large = rig();
    large.nado.others.set(7, other({ volume: 9_000_000, oi: 50_000_000, size: x(20_000) }));
    large.chain.snap.allowedProducts = [2, 7];
    await large.tick();
    assert.deepEqual(await buy(large, 501), []);
  });
  it("what the terminal reads", async () => {
    const r = await start();
    await cond(r, { amountX18: x(120) });
    const srv = r.api.server();
    await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
    try {
      const get = async (p: string): Promise<any> =>
          (await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1${p}`)).json(),
        ms = (await get("/markets")).markets,
        of = (id: number) => ms.find((m: any) => m.productId === id);
      assert.deepEqual(
        [of(2).class, of(2).maxPositionBps, of(2).volumeDayX18],
        ["large", null, String(x(5e7))],
      );
      assert.deepEqual(
        [of(7).class, of(7).maxPositionBps, of(7).volumeDayX18, of(7).thin],
        ["small", 2500, String(x(150_000)), false],
      );
      const a = (await get(`/vaults/${VAULT}/allowance?products=2,7`)).markets,
        s = a.find((m: any) => m.productId === 7);
      assert.equal(s.sizeLimit.class, "small");
      assert.equal(s.sizeLimit.limitX18, String(x(5000)));
      assert.equal(s.sizeLimit.longX18, String(x(1200)));
      assert.equal(s.sizeLimit.leftBuyX18, String(x(3800)));
      assert.equal(s.buy.market.maxAmountX18, String(x(380)));
      assert.deepEqual(s.buy.market.limitedBy, ["SMALL_MARKET_LIMIT"]);
      assert.equal(a.find((m: any) => m.productId === 2).sizeLimit.limitX18, null);
      const risk = await get(`/vaults/${VAULT}/risk`);
      assert.ok(Array.isArray(risk.sizeLimits));
      assert.equal((await get("/config")).limits.smallPositionBps, 2500);
    } finally {
      srv.closeAllConnections();
      srv.close();
    }
  });
});

describe("what the counterparty detector measures losses against", () => {
  const f = (cost: number, equity: number, who = "0xevil", notional = 6000): Fill => ({
      productId: 2,
      counterparty: who,
      notionalX18: x(notional),
      costX18: x(cost),
      equityX18: x(equity),
    }),
    halt = (fills: Fill[], now: number): boolean =>
      analyseCounterparties(fills, x(now), new Set(), { shareBps: () => 0 }, L).some(
        (z) => z.severity === "halt",
      );
  it("ordinary costs of a full vault do not stop it when it is nearly empty", () => {
    for (const [cost, now] of [
      [0.14, 25],
      [6, 900],
    ] as const) {
      assert.equal(halt([f(cost, 20_000)], now), false);
      assert.equal(halt([{ ...f(cost, 0), equityX18: undefined as never }], now), true, "as it was");
    }
  });
  it("draining still stops it: at the same size as before, and after most of the money has left", () => {
    assert.equal(halt([f(100, 20_000)], 20_000), true);
    assert.equal(halt([f(99, 20_000)], 20_000), false);
    assert.equal(halt([f(100, 20_000)], 1000), true, "0.5% of what was there");
    assert.equal(halt([f(50, 20_000), f(2.5, 1000)], 1000), true, "a half before, a half after");
    assert.equal(halt([f(5, 1000)], 1000), true);
    assert.equal(halt([f(4.9, 1000)], 1000), false);
  });
  it("money that was in the vault only for a while makes no difference afterwards", () => {
    assert.equal(halt([f(1, 1_020_000), f(100, 20_000)], 20_000), true);
    assert.equal(halt([f(2550, 1_020_000), f(50, 20_000)], 20_000), true);
  });
  it("giving a little back while the vault is small does not wipe out what was taken while it was large", () => {
    assert.equal(halt([f(490, 100_000), f(-49, 10_000), f(49, 10_000)], 10_000), true);
    assert.equal(halt([f(490, 100_000), f(-49, 10_000)], 10_000), false);
  });
  it("never stops what would not have been stopped by today's equity", () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) % n;
    let stops = 0;
    for (let i = 0; i < 3000; i++) {
      const fills = Array.from({ length: 1 + rnd(8) }, () =>
          f(rnd(400) - 60, 500 + rnd(200_000), `0x${rnd(2)}`),
        ),
        now = 500 + rnd(40_000);
      if (!halt(fills, now)) continue;
      stops++;
      assert.equal(
        halt(
          fills.map((z) => ({ ...z, equityX18: undefined as never })),
          now,
        ),
        true,
      );
    }
    assert.ok(stops > 100);
  });
  it("through the relay: the equity of the minute before each trade, a new vault included", async () => {
    const at = async (
      rows: [ago: number, equity: number][],
      fills: [ago: number, cost: number][],
      now: number,
    ): Promise<boolean> => {
      const r = rig();
      const sec = Math.floor(r.service.now() / 1000),
        min = sec - (sec % 60);
      for (const [ago, e] of rows) r.db.addEquity(VAULT, min - ago * 60, x(e), 10n ** 24n, 10n ** 24n);
      let idx = 0;
      for (const [ago, cost] of fills)
        r.db.addFill(VAULT, {
          idx: ++idx,
          digest: "0x1",
          counterparty: "0x" + "9".repeat(40),
          productId: 2,
          time: min - ago * 60 + 30,
          baseX18: x(1),
          quoteX18: -x(1),
          feeX18: 0n,
          notionalX18: x(6000),
          costX18: x(cost),
          isTaker: true,
        });
      await r.service.detect(r.db.vault(VAULT)!, x(now));
      return r.db.vault(VAULT)!.cpFlag;
    };
    assert.equal(
      await at(
        [
          [600, 20_000],
          [60, 900],
        ],
        [[300, 6]],
        900,
      ),
      false,
    );
    assert.equal(
      await at(
        [
          [600, 20_000],
          [60, 900],
        ],
        [[30, 6]],
        900,
      ),
      true,
      "taken from the small vault",
    );
    assert.equal(await at([], [[1, 60]], 20_000), false);
    assert.equal(await at([], [[1, 100]], 20_000), true, "nothing on record yet");
    assert.equal(await at([[0, 20_000]], [[2, 100]], 20_000), true);
    // A large deposit that stayed for an hour.
    assert.equal(
      await at(
        [
          [600, 20_000],
          [500, 1_020_000],
          [440, 20_000],
        ],
        [
          [480, 1],
          [100, 100],
        ],
        20_000,
      ),
      true,
    );
  });
});

describe("the database", () => {
  it("finds the record before a time, else the first after it", () => {
    const db = new Db(":memory:");
    assert.equal(db.equityAt(VAULT, 100), null);
    db.addEquity(VAULT, 60, 5n, 1n, 1n);
    db.addEquity(VAULT, 120, 7n, 1n, 1n);
    assert.deepEqual(
      [db.equityAt(VAULT, 10), db.equityAt(VAULT, 60), db.equityAt(VAULT, 119), db.equityAt(VAULT, 999)],
      [5n, 5n, 5n, 7n],
    );
  });
});
