/**
 * Thin markets (`thinMarkets`): small positions only, 1% of equity in each and 3% together, tighter prices,
 * and a limit on what may be lost there.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { setLogSink } from "../src/log.ts";
import { evaluateOrder, marketProblems } from "../src/risk/engine.ts";
import { DEFAULT_LIMITS, type Limits } from "../src/risk/limits.ts";
import type { History, Market, Position } from "../src/risk/types.ts";
import { other, rig, VAULT, type Rig } from "./fake.ts";
import { book, ctx, market, NOW, order, x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const ON: Limits = { ...DEFAULT_LIMITS },
  OFF: Limits = { ...DEFAULT_LIMITS, thinMarkets: 0 };

/**
 * $20,000 a day, $50,000 open, about $5,000 a side within 30 bps. The smallest cap is then 1% of $20,000:
 * $200.
 */
const tiny = (over: Partial<Market> = {}): Market =>
  market({
    productId: 7,
    symbol: "TINY-PERP",
    oracleX18: x(10),
    priceIncrementX18: x(0.0001),
    minNotionalX18: x(10),
    volume24hX18: x(20_000),
    openInterestX18: x(50_000),
    ...over,
  });

const none: NonNullable<History["thin"]> = { products: new Set(), loss: [0n, 0n, 0n] };

const ask = (o: Parameters<typeof order>[0] = {}, c: Parameters<typeof ctx>[0] = {}, l = ON): string[] =>
  evaluateOrder(
    order({ productId: 7, priceX18: x(10.01), amountX18: x(19), ...o }),
    ctx({
      markets: [tiny()],
      book: book(10, 1000),
      vault: { allowedProducts: [2, 7, 8, 9, 10] },
      history: { thin: none },
      ...c,
    }),
    l,
  ).violations.map((v) => v.code);

describe("off", () => {
  it("thin markets are refused", () => {
    assert.deepEqual(
      [DEFAULT_LIMITS.thinMarkets, DEFAULT_LIMITS.thinPositionBps, DEFAULT_LIMITS.thinTotalBps],
      [1, 100, 300],
      "the defaults",
    );
    assert.deepEqual(
      ask({}, {}, OFF).filter((c) => c.startsWith("ILLIQUID")),
      ["ILLIQUID_VOLUME", "ILLIQUID_OI", "ILLIQUID_DEPTH"],
    );
  });
  it("then none of its other numbers changes any decision", () => {
    const wild: Limits = { ...OFF };
    for (const k of Object.keys(wild) as (keyof Limits)[])
      if (k.startsWith("thin") && k !== "thinMarkets")
        (wild as unknown as Record<string, unknown>)[k] = typeof wild[k] === "bigint" ? 0n : 1;
    for (const m of [tiny(), tiny({ volume24hX18: x(5e6) }), market({ productId: 7, oracleX18: x(10) })])
      for (const usd of [10, 1000, 200_000])
        for (const amount of [1, 39, 500])
          for (const isBuy of [true, false]) {
            const o = order({ productId: 7, isBuy, priceX18: x(isBuy ? 10.02 : 9.98), amountX18: x(amount) }),
              c = ctx({ markets: [m], book: book(10, usd), vault: { allowedProducts: [7] } });
            assert.deepEqual(evaluateOrder(o, c, wild), evaluateOrder(o, c, OFF));
          }
  });
});

describe("on: small positions only", () => {
  it("$190 passes, $210 does not", () => {
    assert.deepEqual(ask(), []);
    assert.deepEqual(ask({ amountX18: x(21) }), ["THIN_POSITION"]);
  });
  it("the smallest of the four caps counts: equity, depth, volume, open interest", () => {
    const big = {
      account: { equityX18: x(1e6), maintHealthX18: x(1e6), initHealthX18: x(1e6), withdrawableX18: x(1e6) },
    };
    assert.ok(ask({ amountX18: x(60) }, big).includes("THIN_POSITION"), "10% of the depth");
    assert.deepEqual(ask({ amountX18: x(39) }, big), []);
    assert.ok(
      ask({ amountX18: x(39) }, { ...big, markets: [tiny({ volume24hX18: x(7000) })] }).includes(
        "THIN_POSITION",
      ),
    );
    assert.deepEqual(ask({ amountX18: x(34) }, { ...big, markets: [tiny({ volume24hX18: x(7000) })] }), []);
    assert.ok(
      ask({ amountX18: x(39) }, { ...big, markets: [tiny({ openInterestX18: x(7000) })] }).includes(
        "THIN_POSITION",
      ),
    );
  });
  it("what is open already, and what still rests, counts", () => {
    assert.ok(
      ask(
        { amountX18: x(10) },
        { account: { positions: [{ productId: 7, amountX18: x(15), vQuoteX18: -x(150) }] } },
      ).includes("THIN_POSITION"),
    );
    assert.ok(
      ask(
        { amountX18: x(10) },
        {
          account: {
            openOrders: [
              { digest: "0x1", productId: 7, priceX18: x(9.99), amountX18: x(15), reduceOnly: false },
            ],
          },
        },
      ).includes("THIN_POSITION"),
    );
  });
  it("a tighter price band; closing keeps the ordinary one and no cap", () => {
    assert.ok(ask({ priceX18: x(10.02) }).includes("PRICE_BAND_TAKER"));
    assert.ok(ask({ orderType: 0, priceX18: x(10.007), amountX18: x(20) }).includes("PRICE_BAND_MAKER"));
    const held = {
      account: { positions: [{ productId: 7, amountX18: x(500), vQuoteX18: -x(5000) }] },
      history: { thin: { products: new Set([7]), loss: [x(9999), x(9999), x(9999)] as const } },
    };
    assert.deepEqual(ask({ isBuy: false, reduceOnly: true, priceX18: x(9.98), amountX18: x(500) }, held), []);
  });
  it("all thin markets together: 3% of equity", () => {
    const more = [8, 9, 10].map((id) => tiny({ productId: id })),
      positions: Position[] = more.map((m) => ({
        productId: m.productId,
        amountX18: x(19),
        vQuoteX18: -x(190),
      })),
      h = { thin: { ...none, products: new Set([8, 9, 10]) } };
    assert.deepEqual(
      ask(
        { amountX18: x(5) },
        { markets: [tiny(), ...more], account: { positions: positions.slice(0, 2) }, history: h },
      ),
      [],
    );
    assert.deepEqual(
      ask({ amountX18: x(5) }, { markets: [tiny(), ...more], account: { positions }, history: h }),
      ["THIN_TOTAL"],
    );
  });
  it("what was lost there: a day, a week, a month; unknown counts as lost", () => {
    const h = (loss: NonNullable<History["thin"]>["loss"]) => ({
      history: { thin: { products: new Set([7]), loss } },
    });
    assert.deepEqual(ask({}, h([x(99), x(199), x(399)])), []);
    for (const l of [
      [x(100), 0n, 0n],
      [0n, x(200), 0n],
      [0n, 0n, x(400)],
    ] as const)
      assert.deepEqual(ask({}, h(l)), ["THIN_LOSS"]);
    assert.deepEqual(ask({}, h(null)), ["THIN_LOSS"]);
    assert.deepEqual(ask({}, { history: {} }), ["THIN_LOSS"]);
  });
  it("closed whatever the setting: too small even for this, one-sided, crossed, wide, isolated, not listed, unapproved price, closed session", () => {
    const t = (m: Partial<Market>, b = book(10, 1000)) => marketProblems(tiny(m), b, NOW, ON).length > 0;
    assert.equal(t({}), false);
    assert.ok(t({ volume24hX18: x(1999) }));
    assert.ok(t({ openInterestX18: x(1999) }));
    assert.ok(t({}, book(10, 150)));
    assert.ok(t({}, { ...book(10, 1000), bids: [] }));
    assert.ok(t({}, { ...book(10, 1000), asks: [[x(9), x(100)]] }));
    assert.ok(t({}, { ...book(10, 1000), bids: [[x(9.975), x(500)]], asks: [[x(10.025), x(500)]] }));
    assert.ok(t({ isolatedOnly: true }));
    assert.ok(t({ tradingStatus: "post_only" }));
    assert.ok(t({ assetClass: "unsupported" }));
    assert.ok(t({ assetClass: "us_equity" as Market["assetClass"], venueSessionOpen: false }));
  });
  it("a liquid market is judged as before", () => {
    for (const a of [10, 55])
      assert.deepEqual(
        evaluateOrder(order({ amountX18: x(a) }), ctx(), ON),
        evaluateOrder(order({ amountX18: x(a) }), ctx(), DEFAULT_LIMITS),
      );
  });
});

describe("through the whole relay", () => {
  const up = async (env = "{}", o: Parameters<typeof rig>[0] = {}): Promise<Rig> => {
    const r = rig({ env: { RISK_LIMITS_JSON: env }, ...o });
    r.nado.others.set(7, other());
    r.chain.snap.allowedProducts = [2, 7];
    await r.tick();
    return r;
  };
  const buy = async (r: Rig, over: object = {}): Promise<string[]> => {
    const a = await r.submit({ productId: 7, priceX18: x(10.01), amountX18: x(19), ...over });
    return a.accepted ? [] : a.decision.violations.map((v) => v.code);
  };
  it("off: refused; on: a small position, and after a loss there no more, while everything else goes on", async () => {
    assert.ok((await buy(await up('{"thinMarkets":0}'))).includes("ILLIQUID_DEPTH"));
    const r = await up();
    assert.deepEqual(await buy(r), []);
    await r.tick();
    r.nado.others.get(7)!.oracle = x(4);
    r.advance(5000);
    await r.tick();
    assert.deepEqual(
      await buy(r, { priceX18: x(4), amountX18: x(3) }),
      ["THIN_LOSS"],
      "$114 are gone, still open",
    );
    assert.deepEqual(await buy(r, { productId: 2, priceX18: x(1000.5), amountX18: x(1) }), []);
    assert.deepEqual(
      await buy(r, { isBuy: false, reduceOnly: true, priceX18: x(3.995) }),
      [],
      "closing is free of it",
    );
    r.advance(5000);
    await r.tick();
    assert.deepEqual(await buy(r, { priceX18: x(4), amountX18: x(3) }), ["THIN_LOSS"], "taken");
    r.advance(25 * 3_600_000);
    await r.tick();
    assert.deepEqual(await buy(r, { priceX18: x(4), amountX18: x(3) }), [], "the next day");
  });
  it("trades with one stranger in a small market stop the vault sooner than in a large one", async () => {
    const run = async (id: number, env?: string): Promise<boolean> => {
      const r = await up(env);
      r.db.setKv(`thin:${VAULT}`, "[7]");
      for (const n of [1, 2])
        r.db.addFill(VAULT, {
          idx: n,
          digest: "0x1",
          counterparty: "0x" + "9".repeat(40),
          productId: id,
          time: Math.floor(r.service.now() / 1000),
          baseX18: x(1),
          quoteX18: -x(1),
          feeX18: 0n,
          notionalX18: x(300),
          costX18: x(10),
          isTaker: true,
        });
      await r.service.detect(r.db.vault(VAULT)!, x(20_000));
      return r.db.vault(VAULT)!.cpFlag;
    };
    assert.equal(await run(7), true);
    assert.equal(await run(2), false);
    assert.equal(await run(7, '{"thinMarkets":0}'), false);
  });
});
