/** State kept warm: fast in the normal case, and never an excuse to trade on something old. */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { setLogSink } from "../src/log.ts";
import { inLane } from "../src/nado/client.ts";
import { StreamedBook } from "../src/nado/stream.ts";
import { rig, VAULT, type Rig } from "./fake.ts";
import { x } from "./helpers.ts";

before(() => setLogSink(() => undefined));
const wait = (ms: number) => new Promise((z) => setTimeout(z, ms));

const quota = (r: Rig) => {
  (r.client.budget as unknown as { log: unknown[] }).log = [];
};

/** A trader's screen is open and everything is at hand. */
const ready = async (o: Parameters<typeof rig>[0] = {}): Promise<Rig> => {
  const r = rig({ warm: true, ...o });
  await r.tick();
  r.warm!.watch(r.service.vault(VAULT), [2]);
  for (let i = 0; i < 10 && !r.warm!.ready(VAULT, 2); i++) await refresh(r);
  return r;
};

/** Some seconds pass with the stream alive and the reads going on. */
const refresh = async (r: Rig, steps = 4, ms = 700) => {
  for (let i = 0; i < steps; i++) {
    r.advance(ms);
    quota(r);
    r.warm!.tick();
    await wait(3);
    r.nado.tellBook();
    r.warm!.tick();
    await wait(3);
  }
  r.service.cache.get(VAULT)!.checkedMs = r.service.now();
};

const asked = async (r: Rig, f: () => Promise<unknown>): Promise<string[]> => {
  r.nado.queries = [];
  await f();
  return r.nado.queries.slice(0, r.nado.queries.indexOf("place_order") + 1 || undefined);
};

const codes = (d: Awaited<ReturnType<Rig["submit"]>>): string[] =>
  d.accepted ? [] : d.decision.violations.map((q) => q.code);

describe("the normal case", () => {
  it("one request to Nado per order: the order itself", async () => {
    const r = await ready();
    assert.ok(r.warm!.ready(VAULT, 2));
    assert.deepEqual(await asked(r, async () => assert.ok((await r.submit()).accepted)), ["place_order"]);
  });
  it("without warm state everything is read, as before", async () => {
    const r = rig();
    await r.tick();
    const q = await asked(r, async () => assert.ok((await r.submit()).accepted));
    for (const k of ["subaccount_info", "orders", "market_liquidity"]) assert.ok(q.includes(k), k);
  });
  it("decides exactly like a direct read", async () => {
    const r = await ready(),
      v = r.service.vault(VAULT),
      a = await r.service.warmContext(v, [2]),
      b = await r.service.context(v, [2]);
    assert.ok(a);
    for (const [p, q] of [
      [1000.5, 10],
      [1050, 10],
      [1000.5, 70],
      [999, 59.9],
    ] as const) {
      const i = r.intent({ priceX18: x(p), amountX18: x(q) }),
        book = r.warm!.book(2)!;
      assert.deepEqual(
        r.service.judge(i, a, book).violations.map((z) => z.code),
        r.service.judge(i, b, await r.service.market.book(2)).violations.map((z) => z.code),
      );
    }
  });
  it("nothing is kept warm for a vault nobody trades", async () => {
    const r = rig({ warm: true });
    await r.tick();
    r.nado.queries = [];
    for (let i = 0; i < 5; i++) {
      r.advance(1000);
      r.warm!.tick();
      await wait(2);
    }
    assert.deepEqual(r.nado.queries, []);
    assert.equal(r.nado.sockets.length, 0);
  });
  it("is let go a minute after the last order", async () => {
    const r = rig({ warm: true });
    await r.tick();
    await r.submit();
    await refresh(r);
    assert.equal(r.nado.sockets.length, 1);
    r.advance(61_000);
    r.warm!.tick();
    await wait(5);
    r.nado.queries = [];
    r.advance(5000);
    r.warm!.tick();
    await wait(5);
    assert.deepEqual(r.nado.queries, []);
  });
});

describe("our own orders that the state cannot show yet", () => {
  it("one right after the other cannot use the same leverage twice", async () => {
    const r = await ready(),
      out = await Promise.all([r.submit({ amountX18: x(35) }), r.submit({ amountX18: x(35) })]);
    assert.deepEqual(
      out.map((o) => o.accepted),
      [true, false],
    );
    assert.ok(codes(out[1]!).includes("LEVERAGE"));
  });
  it("nor can resting ones", async () => {
    const r = await ready(),
      one = () => r.submit({ orderType: 0, priceX18: x(999), amountX18: x(35) }),
      a = await one(),
      b = await one();
    assert.ok(a.accepted);
    assert.ok(codes(b).includes("LEVERAGE"));
  });
  it("a read that was on its way when the order left is thrown away", async () => {
    const r = await ready(),
      real = r.client.subaccount.bind(r.client);
    let open!: () => void;
    const gate = new Promise<void>((z) => {
      open = z;
    });
    let slow = true;
    (r.client as unknown as { subaccount: unknown }).subaccount = async (s: never) => {
      const old = await real(s);
      if (slow) {
        slow = false;
        await gate;
      }
      return old;
    };
    r.advance(3000);
    r.warm!.tick();
    await wait(5);
    assert.equal(slow, false, "the read has seen the account before the order");
    assert.ok((await r.submit({ amountX18: x(35) })).accepted);
    open();
    await wait(10);
    const look = await r.warm!.account(VAULT, [2]);
    assert.ok(
      !look || look.info.positions.some((p) => p.amountX18 === x(35)),
      "never the account from before",
    );
    assert.ok(codes(await r.submit({ amountX18: x(35) })).includes("LEVERAGE"));
  });
  it("an order without an answer counts too", async () => {
    const r = await ready();
    r.nado.next = "lost";
    const a = await r.submit({ amountX18: x(35) });
    assert.ok(a.accepted);
    assert.equal(a.order.status, "submitting");
    assert.ok(codes(await r.submit({ amountX18: x(35) })).includes("LEVERAGE"));
  });
});

describe("what happens at Nado", () => {
  it("a trade reported by the stream voids the account at once", async () => {
    const r = await ready();
    const a = await r.submit({ orderType: 0, priceX18: x(999), amountX18: x(30) });
    assert.ok(a.accepted);
    await refresh(r);
    assert.ok(r.warm!.ready(VAULT, 2));
    r.nado.orders = [];
    r.nado.fill(a.order.digest, x(30), x(999));
    const look = await r.warm!.account(VAULT, [2]);
    assert.ok(!look || look.info.positions.length === 1);
    const q = await asked(r, () => r.submit());
    assert.ok(q.includes("subaccount_info"));
  });
  it("when the stream is silent the account may be 1.5 seconds old, not four", async () => {
    const r = await ready();
    r.nado.mute = true;
    r.advance(1400);
    assert.ok(r.warm!.ready(VAULT, 2) || r.warm!.book(2) === null);
    r.advance(8000);
    assert.equal(await r.warm!.account(VAULT, [2]), null);
    assert.deepEqual((await asked(r, () => r.submit())).includes("subaccount_info"), true);
  });
  it("a price that moved is noticed before the order, however good the rest looks", async () => {
    const r = await ready();
    r.nado.oracle = x(1100);
    r.advance(2000);
    const a = await r.submit({ priceX18: x(1000.5), isBuy: false, amountX18: x(1) });
    assert.ok(!a.accepted, "selling at 9% below the price of now");
    assert.ok(codes(a).includes("PRICE_BAND_TAKER"));
  });
  it("a halt that is known counts, warm or not", async () => {
    const r = await ready();
    r.db.run("UPDATE vaults SET admin_halt=1");
    const a = await r.submit();
    assert.ok(!a.accepted);
    assert.ok(codes(a).includes("VAULT_HALTED"));
  });
  it("a keeper that has not looked for two minutes stops warm orders too", async () => {
    const r = await ready();
    r.service.cache.get(VAULT)!.checkedMs = r.service.now() - 121_000;
    await assert.rejects(r.submit(), /./);
  });
});

describe("the streamed order book", () => {
  it("is dropped when one change is missing, and read directly until it is whole again", async () => {
    const r = await ready();
    assert.ok(r.warm!.book(2));
    r.nado.lastBook += 5n;
    r.advance(50);
    r.nado.tellBook();
    assert.equal(r.warm!.book(2), null);
    assert.ok((await asked(r, () => r.submit())).includes("market_liquidity"));
    await refresh(r);
    assert.ok(r.warm!.book(2));
  });
  it("is not used when it is older than 1.5 seconds, or from the future", async () => {
    const r = await ready();
    r.advance(1700);
    assert.equal(r.warm!.book(2), null);
    await refresh(r);
    assert.ok(r.warm!.book(2));
    r.advance(-3000);
    assert.equal(r.warm!.book(2), null);
  });
  it("is gone with the connection; orders go on with direct reads", async () => {
    const r = await ready();
    for (const k of [...r.nado.sockets]) {
      k.close();
      k.onclose?.();
    }
    assert.equal(r.warm!.book(2), null);
    assert.ok(
      (await asked(r, async () => assert.ok((await r.submit()).accepted))).includes("market_liquidity"),
    );
    r.advance(2000);
    await refresh(r);
    assert.equal(r.nado.sockets.length, 1);
    assert.ok(r.warm!.book(2), "connected again");
  });
  it("a liquidity that is taken away is seen", async () => {
    const r = await ready();
    r.advance(100);
    r.nado.tellBook({ asks: r.nado.levels(1).map(([p]) => [p, "0"]) });
    const a = await r.submit();
    assert.ok(!a.accepted, codes(a).join());
  });
  it("a read plus changes gives the same book as reading later", () => {
    const b = new StreamedBook(),
      ev = (last: bigint, max: bigint, bids: [bigint, bigint][], asks: [bigint, bigint][] = []) =>
        b.apply({
          type: "book_depth",
          last_max_timestamp: `${last}`,
          max_timestamp: `${max}`,
          bids: bids.map((q) => q.map(String)),
          asks: asks.map((q) => q.map(String)),
        });
    ev(1n, 5n, [[99n, 1n]]);
    ev(5n, 9n, [[98n, 7n]]);
    assert.equal(b.get(), null);
    assert.ok(b.load({ bids: [[99n, 4n]], asks: [[101n, 3n]], timeMs: 0 }, 5n, 0));
    assert.deepEqual(b.get()!.bids, [
      [99n, 4n],
      [98n, 7n],
    ]);
    ev(9n, 12n, [[99n, 0n]], [[100n, 2n]]);
    assert.deepEqual(
      [b.get()!.bids, b.get()!.asks],
      [
        [[98n, 7n]],
        [
          [100n, 2n],
          [101n, 3n],
        ],
      ],
    );
    ev(13n, 14n, []);
    assert.equal(b.get(), null, "a gap");
  });
  it("a read from before the first change we have is not enough", () => {
    const b = new StreamedBook();
    b.apply({ type: "book_depth", last_max_timestamp: "50", max_timestamp: "60", bids: [], asks: [] });
    assert.equal(b.load({ bids: [], asks: [], timeMs: 0 }, 40n, 0), false);
    assert.equal(b.get(), null);
  });
  it("crossed books are not believed", () => {
    const b = new StreamedBook();
    b.load({ bids: [[100n, 1n]], asks: [[99n, 1n]], timeMs: 0 }, 1n, 0);
    assert.equal(b.get(), null);
  });
});

describe("the quota", () => {
  it("warm state never takes what traders and the keeper need", async () => {
    const r = await ready();
    quota(r);
    let n = 0;
    await inLane("warm", async () => {
      while (r.client.budget.warm(2) && n < 500) {
        await r.client.subaccount(r.nado.sub);
        n++;
      }
    });
    assert.ok(n > 5 && n < 60, String(n));
    assert.equal(r.client.budget.warm(2), false);
    const leave = r.client.budget.enter("trader", VAULT);
    assert.ok(leave, "a trader still gets in");
    leave();
    assert.ok(r.client.budget.hasRoom(), "and so does the keeper");
  });
  it("an order that has everything at hand leaves although the quota is used up", async () => {
    const r = await ready();
    const enter = r.client.budget.enter.bind(r.client.budget);
    (r.client.budget as unknown as { enter: unknown }).enter = (lane: string, k?: string) =>
      lane === "trader" ? null : enter(lane as never, k);
    assert.ok((await r.submit()).accepted);
    r.advance(20_000);
    await assert.rejects(r.submit(), /quota/);
  });
});

describe("the relay's own time per order", () => {
  it("with 60 ms to Nado: when warm an order asks nothing before it leaves and takes less than one round trip; else one and more", async () => {
    const reads: number[] = [],
      run = async (warm: boolean): Promise<number> => {
        const r = warm ? await ready() : rig();
        if (!warm) await r.tick();
        r.cfg.limits.ordersPerMinute = 1000;
        let before = 0;
        const own: number[] = [],
          real = r.client.placeOrder.bind(r.client);
        let at = 0;
        (r.client as unknown as { placeOrder: unknown }).placeOrder = (...p: Parameters<typeof real>) => {
          at = performance.now();
          if (warm) reads.push(r.nado.queries.length - before);
          return real(...p);
        };
        for (let n = 0; n < 9; n++) {
          r.nado.delay = 0;
          if (warm) await refresh(r);
          else r.advance(4000);
          quota(r);
          r.nado.delay = 60;
          before = r.nado.queries.length;
          const t = performance.now();
          assert.ok((await r.submit({ orderType: 0, priceX18: x(990 - n), amountX18: x(0.2) })).accepted);
          own.push(at - t);
        }
        return own.sort((a, b) => a - b)[4]!;
      };
    const cold = await run(false),
      hot = await run(true);
    assert.ok(cold >= 55, `cold ${cold}`);
    assert.deepEqual(
      reads,
      reads.map(() => 0),
    );
    assert.ok(hot < 50, `warm ${hot}`);
  });
});
