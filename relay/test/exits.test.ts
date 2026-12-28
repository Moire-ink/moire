/**
 * What an exit takes out of Nado: the relay's figure against the contract's own formula, and what is closed
 * for it.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { askedOfNado } from "../src/keeper.ts";
import { setLogSink } from "../src/log.ts";
import { abs, mul, ONE } from "../src/units.ts";
import { PRICE1, rig, VAULT, type Rig } from "./fake.ts";
import { x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const U = 10n ** 6n,
  min = (a: bigint, b: bigint) => (a < b ? a : b),
  VIRTUAL = 10n ** 12n;

/**
 * `_redemptions.pay()` and `_withdraw()` of a settlement, or `_withdraw()` alone (`retryWithdrawal`). Units
 * of USDT0. 0: nothing is asked for.
 */
function contractWant(
  shares: bigint,
  nav: bigint,
  supply: bigint,
  cash: bigint,
  fees = 0n,
  settle = true,
): bigint {
  const value = (s: bigint) => (s * (nav + 1n)) / (supply + VIRTUAL),
    free = () => (cash > 10n * U ? cash - 10n * U : 0n);
  if (settle) {
    const all = value(shares),
      fee = min(fees, all / 10n);
    if (all - fee <= free()) return 0n;
    const paid = min(shares, (free() * (supply + VIRTUAL)) / (nav + 1n)),
      a = value(paid);
    cash -= a - min(fees, a / 10n);
    shares -= paid;
  }
  const owed = value(shares);
  if (owed <= free()) return 0n;
  return ((owed - free()) * 101n) / 100n + (cash < 12n * U ? 12n * U - cash : 0n);
}

const asked = (shares: bigint, nav: bigint, supply: bigint, cash: bigint) =>
  askedOfNado(shares, { sharePrice: ((nav + 1n) * 10n ** 36n) / (supply + VIRTUAL), cash });

describe("the relay's figure is the contract's", () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647,
    amount = (lo: number, hi: number) => BigInt(Math.round(lo * (hi / lo) ** rnd() * 1e6));
  it("over many vaults: never below, and above by rounding only", () => {
    let paidFromCash = 0,
      needed = 0;
    for (let i = 0; i < 20_000; i++) {
      const nav = amount(15, 2_000_000),
        supply = (nav * 10n ** 12n * BigInt(Math.round(1e6 * (0.4 + 2 * rnd())))) / 10n ** 6n,
        cash = i % 5 === 0 ? 0n : min(amount(0.5, 60), nav),
        shares = (supply * BigInt(1 + Math.floor(rnd() * 1e6))) / 10n ** 6n;
      const want = contractWant(shares, nav, supply, cash) * 10n ** 12n,
        retry = contractWant(shares, nav, supply, cash, 0n, false) * 10n ** 12n,
        mine = asked(shares, nav, supply, cash),
        say = `${i}: ${shares} of ${supply}, nav ${nav}, cash ${cash}: ${mine} for ${want}`;
      assert.ok(mine >= want && mine >= retry, say);
      if (want === 0n) {
        paidFromCash++;
        assert.ok(mine <= 3n * U * 10n ** 12n, say);
        continue;
      }
      needed++;
      assert.ok(mine - want <= 6n * 10n ** 12n, say); // the contract rounds down up to four times on the way
      // What only lowers the contract's need: deposits of the round, and the fees that the oldest batch still
      // owes.
      assert.ok(mine >= contractWant(shares, nav, supply, cash + amount(10, 5000)) * 10n ** 12n, say);
      assert.ok(mine >= contractWant(shares, nav, supply, cash, amount(0.1, 3)) * 10n ** 12n, say);
    }
    assert.ok(needed > 10_000 && paidFromCash > 100, `${needed} ${paidFromCash}`);
  });
  it("the refill of the fee cash is what is missing, not always 12", () => {
    const at = (cash: number) => askedOfNado(1000n * ONE, { sharePrice: PRICE1, cash: BigInt(cash * 1e6) });
    assert.equal(at(0), x(1022));
    assert.equal(at(4), x(1018));
    assert.equal(at(10), x(1012));
    assert.equal(at(11), x(1010.99));
    assert.equal(at(1009), x(3.01));
    assert.equal(at(1010), 0n);
    assert.equal(askedOfNado(0n, { sharePrice: PRICE1, cash: 0n }), 0n);
  });
});

describe("what is closed for an exit", () => {
  /** A vault with this much at Nado, one long position in dollars, and a leaver whose request is final. */
  const leaving = async (o: {
    equity: number;
    long: number;
    shares: number;
    cash: number;
    leverage: number;
    price?: number;
  }): Promise<Rig> => {
    const r = rig();
    await r.tick();
    r.nado.quote = x(o.equity);
    r.nado.position = x(o.long / 1000);
    r.nado.vQuote = x(-o.long);
    Object.assign(r.chain.snap, {
      maxLeverageX100: o.leverage * 100,
      cash: BigInt(Math.round(o.cash * 1e6)),
      sharePrice: (PRICE1 * BigInt(Math.round((o.price ?? 1) * 1e6))) / 10n ** 6n,
      cutoffSec: Math.floor(r.service.now() / 1000) - 1,
    });
    r.advance(31_000);
    r.requestRedeem(BigInt(Math.round(o.shares * 1e6)) * 10n ** 12n);
    return r;
  };
  const closes = (r: Rig) => r.db.orders(VAULT, 200).filter((o) => o.source === "relay"),
    notional = (r: Rig) => mul(abs(r.nado.position), r.nado.oracle);
  /**
   * NadoLib.withdrawable(): a tenth of the free margin stays, and the rest keeps the vault's own leverage
   * limit.
   */
  const limit = (r: Rig) =>
    min(
      (r.nado.withdrawable() * 9n) / 10n,
      r.nado.equity() - (notional(r) * 100n) / BigInt(r.chain.snap.maxLeverageX100),
    );
  const want = (r: Rig) => askedOfNado(r.chain.snap.pendingRedeemShares, r.chain.snap);
  const go = async (r: Rig, n = 40) => {
    for (let i = 0; i < n && !r.chain.sent.some((c) => c.fn === "settle"); i++) {
      await r.tick();
      r.advance(20_000);
    }
  };

  it("nothing, when what stays carries the position (25.84 at Nado, $109 long, limit 10x, 10.70 shares leave)", async () => {
    const r = await leaving({
      equity: 25.84,
      long: 109,
      shares: 10.7,
      cash: 10.04,
      leverage: 10,
      price: 0.975443,
    });
    await go(r, 5);
    assert.equal(closes(r).length, 0);
    assert.equal(r.nado.position, x(0.109));
    assert.ok(want(r) > x(12.4) && want(r) < x(12.6), String(want(r)));
    assert.ok(limit(r) >= want(r));
    assert.ok(r.chain.sent.some((c) => c.fn === "settle"));
  });
  for (const [name, o] of [
    [
      "the vault's leverage limit decides",
      { equity: 2000, long: 15_000, shares: 1000, cash: 10, leverage: 10 },
    ],
    ["Nado's margin decides", { equity: 2000, long: 20_000, shares: 1500, cash: 10, leverage: 50 }],
    [
      "no cash in the vault, so the 12 are asked for too",
      { equity: 2000, long: 15_000, shares: 1000, cash: 0, leverage: 10 },
    ],
    [
      "a small vault that has to give up a part",
      { equity: 60, long: 500, shares: 20, cash: 10, leverage: 10 },
    ],
  ] as const)
    it(`a part, and then the contract can pay: ${name}`, async () => {
      const r = await leaving(o),
        start = notional(r);
      assert.ok(limit(r) < want(r), "or nothing would have to be closed");
      await go(r);
      assert.ok(limit(r) >= want(r), `${limit(r)} can leave, ${want(r)} is asked for`);
      assert.ok(r.nado.position > 0n && notional(r) < start);
      // Not more than one smallest order too much, twice: for the trades' own cost, and for rounding up to
      // it.
      const kept = Number(notional(r)) / 1e18,
        equity = Number(r.nado.equity()) / 1e18,
        w = Number(want(r)) / 1e18,
        most = Math.min((equity - w) * o.leverage, (equity - (w * 1.01) / 0.9) / 0.06);
      assert.ok(kept > most - 240, `${kept} of ${most} are kept`);
      assert.ok(r.chain.sent.some((c) => c.fn === "settle"));
    });
  it("money of the round's deposits does not make the relay's figure too small: it only pays a part of the exit", async () => {
    const r = await leaving({
        equity: 25.84,
        long: 109,
        shares: 10.7,
        cash: 10.04,
        leverage: 10,
        price: 0.975443,
      }),
      before = want(r);
    r.chain.snap.cash += 25n * U;
    assert.ok(want(r) < before);
    await go(r, 3);
    assert.equal(closes(r).length, 0);
  });
});

/**
 * A vault with 26.42 at Nado and a $46 long, 10.7 shares leave. The settlement asks Nado for 12.65; the
 * exchange takes it a second later, the chain may show it only half an hour later. In between it must not be
 * taken off twice: that would close the trader's position for money that has already left.
 */
describe("money that has left the exchange and is not in the vault yet", () => {
  const W = 12_656_954n;
  const start = async (long = 46): Promise<Rig> => {
    const r = rig();
    await r.tick();
    r.nado.quote = x(26.42);
    r.nado.position = x(long / 1000);
    r.nado.vQuote = x(-long);
    Object.assign(r.chain.snap, {
      maxLeverageX100: 1000,
      cash: 10_043_113n,
      sharePrice: (PRICE1 * 989n) / 1000n,
      nav: 36_421_557n,
      cutoffSec: Math.floor(r.service.now() / 1000) - 1,
    });
    r.advance(31_000);
    r.requestRedeem((107n * ONE) / 10n);
    return r;
  };
  const codes = (d: { violations: { code: string }[] }) => d.violations.map((q) => q.code).join();
  const closes = (r: Rig) => r.db.orders(VAULT, 200).filter((o) => o.source === "relay"),
    sec = (r: Rig) => Math.floor(r.service.now() / 1000),
    cache = (r: Rig) => r.service.cache.get(VAULT)!;
  /** The settlement, as the exchange has it at once; and as the chain and the index show it. */
  const taken = (r: Rig) => r.nado.take(W * 10n ** 12n);
  const shown = (r: Rig, at = sec(r)) => {
    const e = String(r.chain.snap.currentEpoch),
      left = 10_656_455_720_307_888_263n;
    r.event("EpochSettled", { epoch: e, nav: "36421557", sharePrice: "0", feeShares: "0" }, at);
    r.event(
      "RedemptionPaid",
      { epoch: e, shares: String((107n * ONE) / 10n - left), assets: "43113", fees: "0" },
      at,
    );
    r.event("WithdrawalSubmitted", { epoch: e, assets: String(W) }, at);
    Object.assign(r.chain.snap, {
      inFlight: true,
      cash: 9_000_000n,
      currentEpoch: r.chain.snap.currentEpoch + 1,
      queuedShares: left,
      pendingRedeemShares: left,
      cutoffSec: sec(r) + 900,
    });
  };
  /** The allowance of requests runs on the real clock, which stands still here. */
  const rested = (r: Rig) => {
    (r.client.budget as unknown as { log: unknown[] }).log = [];
  };
  const arrives = (r: Rig) => Object.assign(r.chain.snap, { inFlight: false, cash: 9_000_000n + W });
  const go = async (r: Rig, sec: number, step = 5) => {
    for (let t = 0; t < sec; t += step) {
      r.advance(step * 1000);
      rested(r);
      await r.tick();
    }
  };

  it("costs the trader nothing: no position is closed, and they trade on with what is left", async () => {
    const r = await start(20);
    await r.tick();
    assert.ok(r.chain.sent.some((c) => c.fn === "settle"));
    taken(r);
    shown(r);
    await go(r, 10);
    assert.equal(cache(r).owedX18, 0n);
    assert.equal(cache(r).requestedX18, 0n);
    assert.equal(cache(r).sending, false);
    const more = await r.submit({ amountX18: x(0.105) });
    assert.ok(more.accepted, more.accepted ? "" : codes(more.decision));
    await go(r, 1800, 30);
    assert.equal(closes(r).length, 0);
    assert.equal(r.nado.position, x(0.125));
    arrives(r);
    await go(r, 60);
    assert.equal(cache(r).owedX18, 0n);
    assert.equal(closes(r).length, 0);
  });
  it("nor when the chain is read from a node that is behind, or Nado's two answers are of different moments", async () => {
    const r = await start();
    await r.tick();
    taken(r);
    await go(r, 10);
    assert.ok(cache(r).owedX18 > 0n, "the settlement is not seen yet");
    shown(r);
    await go(r, 60);
    assert.equal(closes(r).length, 0);
    const q = await start();
    q.nado.withdrawableCap = x(9.6);
    await q.tick();
    await go(q, 10);
    assert.equal(closes(q).length, 0);
    q.nado.withdrawableCap = null;
    await go(q, 60);
    assert.equal(closes(q).length, 0);
  });
  it("nor when the index knows the withdrawal before the snapshot does", async () => {
    const r = await start();
    await r.tick();
    taken(r);
    const old = { ...r.chain.snap };
    shown(r);
    const now = r.chain.snap;
    r.chain.snap = old;
    await go(r, 50);
    assert.equal(closes(r).length, 0);
    assert.equal(cache(r).sending, true);
    r.chain.snap = now;
    await go(r, 30);
    assert.equal(cache(r).owedX18, 0n);
    assert.equal(closes(r).length, 0);
  });
  it("the exits that come after it still get their margin", async () => {
    const r = await start(200);
    await r.tick();
    taken(r);
    shown(r);
    await go(r, 10);
    assert.equal(cache(r).owedX18, 0n);
    r.requestRedeem(12n * ONE);
    r.chain.snap.cutoffSec = sec(r) - 1;
    await go(r, 10);
    assert.ok(cache(r).owedX18 > x(12.8) && cache(r).owedX18 < x(12.9), String(cache(r).owedX18));
    await go(r, 60);
    assert.ok(closes(r).length > 0);
  });
  it("a withdrawal Nado has dropped is owed as before, and margin is freed for it, but not in the first two minutes", async () => {
    const r = await start(250);
    await r.tick();
    shown(r);
    r.nado.withdrawableCap = x(5);
    await go(r, 100);
    assert.equal(cache(r).sending, true);
    assert.ok(cache(r).owedX18 > x(13));
    assert.equal(closes(r).length, 0);
    const res = await r.submit({ amountX18: x(0.105) });
    assert.ok(!res.accepted, "the money for the exit is not lent out");
    await go(r, 90);
    assert.equal(cache(r).sending, false);
    assert.ok(closes(r).length > 0);
  });
  it("without the archive nothing is assumed: the exit still limits the trader, and nothing is closed for it", async () => {
    const r = await start();
    await r.tick();
    taken(r);
    shown(r);
    r.nado.archiveDown = true;
    for (let i = 0; i < 60; i++) {
      r.advance(5000);
      rested(r);
      await r.keeper.tick();
    }
    assert.ok(cache(r).owedX18 > x(13));
    assert.equal(closes(r).length, 0);
    r.nado.archiveDown = false;
    await go(r, 60);
    assert.equal(cache(r).owedX18, 0n);
  });
  it("an older withdrawal is not taken for the one under way, nor is a deposit", async () => {
    const r = await start();
    await r.tick();
    taken(r);
    shown(r);
    await go(r, 90);
    arrives(r);
    await go(r, 10);
    Object.assign(r.chain.snap, { inFlight: true, cash: 9_000_000n });
    await go(r, 5);
    assert.equal(cache(r).sending, true);
    assert.ok(cache(r).owedX18 > x(13), "the first one has arrived already");
    await go(r, 30);
    assert.equal(cache(r).sending, false);
  });
  for (const wait of [20, 40, 75, 400])
    it(`the chain is read from a node ${wait} seconds behind the index: nothing is closed, and it is told apart from money that has arrived`, async () => {
      const r = await start();
      await r.tick();
      taken(r);
      const old = { ...r.chain.snap };
      shown(r);
      const now = r.chain.snap;
      r.chain.snap = old;
      await go(r, wait);
      assert.equal(closes(r).length, 0);
      assert.equal(r.keeper.state(VAULT).landed, null);
      r.chain.snap = now;
      await go(r, 60);
      assert.equal(cache(r).owedX18, 0n);
      assert.equal(closes(r).length, 0);
    });
  it("neither the node nor the index shows our own settlement for a while", async () => {
    const r = await start();
    await r.tick();
    taken(r);
    const at = sec(r);
    r.index.stuck = true;
    await go(r, 60);
    assert.equal(closes(r).length, 0);
    assert.equal(cache(r).sending, true);
    r.index.stuck = false;
    shown(r, at);
    await go(r, 30);
    assert.equal(cache(r).owedX18, 0n);
    assert.equal(closes(r).length, 0);
  });
  it("the index stands still during the flight", async () => {
    const r = await start();
    await r.tick();
    taken(r);
    r.index.stuck = true;
    Object.assign(r.chain.snap, {
      inFlight: true,
      cash: 9_000_000n,
      currentEpoch: r.chain.snap.currentEpoch + 1,
      queuedShares: (106n * ONE) / 10n,
      pendingRedeemShares: (106n * ONE) / 10n,
      cutoffSec: sec(r) + 900,
    });
    await go(r, 1500, 30);
    assert.equal(closes(r).length, 0);
    assert.ok(cache(r).owedX18 > x(13), "the trader stays limited");
  });
  it("a node that never catches up does not hold back the margin for ever", async () => {
    const r = await start(250);
    r.nado.withdrawableCap = x(5);
    r.chain.settleRefusal = "NotReady";
    r.chain.snap.queuedShares = r.chain.snap.pendingRedeemShares;
    r.event(
      "EpochSettled",
      { epoch: String(r.chain.snap.currentEpoch), nav: "1", sharePrice: "0", feeShares: "0" },
      sec(r),
    );
    await go(r, 1200, 30);
    assert.equal(closes(r).length, 0);
    await go(r, 1800, 30);
    assert.ok(closes(r).length > 0);
  });
  it("after a restart a withdrawal that has arrived is still known to have arrived", async () => {
    const r = await start();
    await r.tick();
    taken(r);
    shown(r);
    await go(r, 90);
    arrives(r);
    await go(r, 70);
    const key = r.keeper.state(VAULT).landed;
    assert.ok(key);
    (r.keeper as unknown as { memo: Map<string, unknown> }).memo.clear();
    Object.assign(r.chain.snap, { inFlight: true, cash: 9_000_000n });
    await go(r, 60);
    assert.equal(r.keeper.state(VAULT).landed, key);
    assert.ok(cache(r).owedX18 > x(13));
  });
  it("Nado is not asked again once it is known", async () => {
    const r = await start();
    await r.tick();
    taken(r);
    shown(r);
    await go(r, 10);
    const n = r.nado.queries.filter((k) => k === "events").length;
    assert.ok(n >= 1 && n <= 2, String(n));
    await go(r, 600, 30);
    assert.equal(r.nado.queries.filter((k) => k === "events").length, n);
  });
});
