/**
 * Limits that look at more than one market, and markets that stop being fit to trade while a vault is in
 * them.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { EARNED } from "../src/db.ts";
import { setLogSink } from "../src/log.ts";
import { computeMode, evaluateOrder, staleOrders } from "../src/risk/engine.ts";
import { DEFAULT_LIMITS, type Limits } from "../src/risk/limits.ts";
import type { Position } from "../src/risk/types.ts";
import { abs } from "../src/units.ts";
import { other, rig, VAULT, type Rig } from "./fake.ts";
import { book, ctx, market, order, x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const $ = (v: bigint): number => Number(v) / 1e18,
  EQ = 20_000;

const why = (a: Awaited<ReturnType<Rig["submit"]>>): string[] =>
  a.accepted ? [] : a.decision.violations.map((v) => v.code);

describe("funding is limited for all markets together", () => {
  const ids = Array.from({ length: 12 }, (_, i) => i + 2),
    hot = (rate = 0.0199) =>
      ids.map((id) =>
        market({
          productId: id,
          fundingRate24h: rate,
          volume24hX18: x(150_000),
          openInterestX18: x(120_000),
          small: false,
        }),
      ),
    at = (id: number, a: number): Position => ({ productId: id, amountX18: x(a), vQuoteX18: -x(a * 1000) });
  const codes = (
    positions: Position[],
    o: Parameters<typeof order>[0],
    ms = hot(),
    openOrders: object[] = [],
  ) =>
    evaluateOrder(
      order({ priceX18: x(1000), ...o }),
      ctx({
        markets: ms,
        vault: { allowedProducts: ids },
        account: { positions, openOrders: openOrders as never },
      }),
      DEFAULT_LIMITS,
    ).violations.map((v) => v.code);
  it("twelve markets at the largest rate: the second one is refused already", () => {
    const positions: Position[] = [];
    for (const id of ids)
      if (!codes(positions, { productId: id, amountX18: x(4.9) }).length) positions.push(at(id, 4.9));
    assert.equal(positions.length, 1);
    assert.deepEqual(codes(positions, { productId: 3, amountX18: x(4.9) }), ["FUNDING_AGAINST"]);
    assert.deepEqual(
      codes([], { productId: 3, amountX18: x(4.9) }, hot(), [
        { digest: "a", productId: 2, amountX18: x(4.9), priceX18: x(1000), reduceOnly: false },
      ]),
      ["FUNDING_AGAINST"],
      "an order that rests counts as filled",
    );
    assert.deepEqual(
      codes(positions, { productId: 3, amountX18: x(4.9), isBuy: false }),
      [],
      "the side that earns stays open",
    );
    assert.deepEqual(codes(positions, { amountX18: x(4.9), isBuy: false, reduceOnly: true }), []);
    assert.deepEqual(
      codes([at(2, -4.9)], { productId: 3, amountX18: x(4.9) }),
      [],
      "what another position earns is taken off",
    );
    assert.deepEqual(
      codes([at(2, -4.9)], { productId: 3, amountX18: x(5.1) }),
      ["FUNDING_AGAINST"],
      "but no single market may cost more than its own limit",
    );
  });
  it("rates that rise together, and what was paid by many markets, stop new risk as well", () => {
    const twelve = ids.map((id) => at(id, 4.9)),
      mode = (rate: number) =>
        computeMode(
          ctx({ markets: hot(rate), vault: { allowedProducts: ids }, account: { positions: twelve } }),
          DEFAULT_LIMITS,
        );
    assert.equal(mode(0.0003).mode, "normal");
    assert.deepEqual([mode(0.0199).mode, mode(0.0199).reasons[0]!.code], ["reduce_only", "FUNDING_AGAINST"]);
    const r = rig(),
      sec = Math.floor(Date.now() / 1000),
      paid = () => $(r.service.history(r.service.vault(VAULT), r.chain.snap).fundingPaid24hX18);
    for (const id of ids) r.db.addFunding(VAULT, id, sec, x(10));
    assert.equal(paid(), 120);
    r.db.addFunding(VAULT, EARNED, sec, -x(30));
    assert.equal(paid(), 90);
    r.db.addFunding(VAULT, EARNED, sec, -x(500));
    assert.equal(paid(), 10, "never less than the market that paid most");
  });
  it("ordinary rates leave an ordinary vault alone", () => {
    for (const [lev, n] of [
      [3, 5],
      [10, 10],
    ] as const)
      assert.equal(
        computeMode(
          ctx({
            markets: hot(0.0003),
            vault: { allowedProducts: ids, maxLeverageX100: 5000 },
            account: { positions: ids.slice(0, n).map((id) => at(id, (EQ * lev) / n / 1000)) },
          }),
          DEFAULT_LIMITS,
        ).mode,
        "normal",
      );
  });
});

describe("the loss limit of thin markets", () => {
  const ON = { env: { RISK_LIMITS_JSON: '{"thinMarkets":1,"thinPositionBps":100,"thinTotalBps":300}' } };
  const start = async () => {
    const r = rig(ON);
    r.nado.others.set(7, other());
    r.chain.snap.allowedProducts = [2, 7];
    await r.tick();
    const turn = async (ms = 5000) => {
      r.advance(ms);
      (r.client.budget as any).log = [];
      await r.tick();
    };
    assert.deepEqual(why(await r.submit({ productId: 7, priceX18: x(10.01), amountX18: x(19) })), []);
    await turn();
    return { r, turn, tiny: r.nado.others.get(7)! };
  };
  const rest = (r: Rig, size: bigint, p: bigint) =>
    r.submit({
      productId: 7,
      isBuy: false,
      orderType: 0,
      priceX18: p,
      amountX18: size,
      expiration: BigInt(Math.floor(r.service.now() / 1000) + 600),
    });
  it("once it is reached the position cannot be turned round, only closed", async () => {
    const { r, turn, tiny } = await start(),
      from = $(r.nado.equity());
    tiny.oracle = x(4);
    for (let k = 0; k < 7; k++) await turn();
    assert.deepEqual(why(await rest(r, abs(tiny.position), x(4))), ["THIN_LOSS"]);
    assert.deepEqual(
      why(
        await r.submit({
          productId: 7,
          isBuy: false,
          reduceOnly: true,
          priceX18: x(3.998),
          amountX18: abs(tiny.position),
        }),
      ),
      [],
    );
    await turn();
    assert.deepEqual(why(await rest(r, x(5), x(4))), ["THIN_LOSS"]);
    const lost = from - $(r.nado.equity());
    assert.ok(lost < 130);
  });
  it("an order that rested before is taken off the book", async () => {
    const { r, turn, tiny } = await start(),
      a = await rest(r, abs(tiny.position), x(10));
    assert.ok(a.accepted);
    await turn();
    assert.equal(r.nado.orders.length, 1);
    tiny.oracle = x(4);
    for (let k = 0; k < 2; k++) await turn();
    assert.equal(r.nado.orders.length, 0);
  });
});

describe("ordinary markets that became too small, or are no longer the vault's", () => {
  const OFF: Limits = { ...DEFAULT_LIMITS, thinMarkets: 0 }; // on: "over the limit" in test/sizes.test.ts
  const long = { positions: [{ productId: 2, amountX18: x(10), vQuoteX18: -x(10_000) }] },
    sell = { isBuy: false, orderType: 0 as const, priceX18: x(1001), amountX18: x(10) },
    codes = (o: object, c: Parameters<typeof ctx>[0]) =>
      evaluateOrder(order(o), ctx({ account: long, ...c }), OFF).violations.map((v) => v.code);
  const pulled = (c: Parameters<typeof ctx>[0], b: ReturnType<typeof book> | null = book()) =>
    staleOrders(
      ctx({
        ...c,
        account: {
          ...long,
          openOrders: [
            { digest: "a", productId: 2, amountX18: -x(10), priceX18: x(1001), reduceOnly: false },
          ],
        },
      }),
      new Map(b ? [[2, b]] : []),
      OFF,
    ).map((o) => o.why);
  it("a resting order of the position's size counts as opening there; a reduce-only one is let through", () => {
    assert.deepEqual(codes(sell, {}), [], "fine in a healthy market");
    assert.deepEqual(codes(sell, { market: { volume24hX18: x(90_000) } }), ["ILLIQUID_VOLUME"]);
    assert.deepEqual(codes(sell, { vault: { allowedProducts: [3] } }), ["MARKET_NOT_ALLOWED"]);
    const out = { isBuy: false, reduceOnly: true, priceX18: x(999.5), amountX18: x(10) };
    assert.deepEqual(codes(out, { market: { volume24hX18: x(1000) } }), []);
    assert.deepEqual(codes(out, { vault: { allowedProducts: [3] } }), []);
  });
  it("such orders are pulled, but not for a wobble around the limits or a book that could not be read", () => {
    assert.deepEqual(pulled({}), []);
    assert.deepEqual(pulled({ market: { volume24hX18: x(90_000) } }), []);
    assert.deepEqual(pulled({ market: { volume24hX18: x(70_000) } }), ["market too small"]);
    assert.deepEqual(pulled({}, book(1000, 3000)), ["market too small"]);
    assert.deepEqual(pulled({}, null), []);
    assert.deepEqual(pulled({ vault: { allowedProducts: [3] } }), ["market not allowed any more"]);
  });
});

describe("what counts as closing", () => {
  it("a market with any problem: only a reduce-only order counts as closing", () => {
    const look = (m: object, o: object) =>
      evaluateOrder(
        order({ isBuy: false, priceX18: x(1000), amountX18: x(10), ...o }),
        ctx({
          markets: [market(m)],
          account: { positions: [{ productId: 2, amountX18: x(10), vQuoteX18: -x(10_000) }] },
        }),
        DEFAULT_LIMITS,
      ).violations.map((v) => v.code);
    for (const [m, why] of [
      [{ assetClass: "us_equity", venueSessionOpen: false }, "MARKET_CLOSED"],
      [{ tradingStatus: "reduce_only" }, "MARKET_STATUS"],
      [{ assetClass: "unsupported" }, "MARKET_UNSUPPORTED"],
      [{ volume24hX18: x(1000) }, "ILLIQUID_VOLUME"],
    ] as const) {
      for (const orderType of [0, 1]) assert.ok(look(m, { orderType }).includes(why), why);
      assert.deepEqual(look(m, { reduceOnly: true, orderType: 1 }), [], `${why}: getting out`);
    }
    assert.deepEqual(look({}, { orderType: 0 }), [], "a sound market: a take profit may rest");
  });
});
