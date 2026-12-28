/**
 * The keeper: requests that are not final, vaults without fee cash, auto-exit spam, unknown signers, refused
 * settlements, tokens it did not ask for.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Db } from "../src/db.ts";
import { Ledger } from "../src/ledger.ts";
import { setLogSink } from "../src/log.ts";
import { ONE } from "../src/units.ts";
import { FACTORY, other, PRICE1, rig, VAULT, type Other, type Rig } from "./fake.ts";
import { x } from "./helpers.ts";

before(() => setLogSink(() => undefined));
const U = 10n ** 6n;

const ready = async (o: Parameters<typeof rig>[0] = {}): Promise<Rig> => {
  const r = rig(o);
  await r.tick();
  return r;
};

const acct = (i: number): string => `0x${i.toString(16).padStart(40, "0")}`;

const A = acct(0xaa),
  B = acct(0xbb);

const sent = (r: Rig, fn: string) => r.chain.sent.filter((c) => c.fn === fn);

const get = async (r: Rig, path: string): Promise<any> => {
  const srv = r.api.server();
  await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
  after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  return (await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1${path}`)).json();
};

describe("only what can no longer be cancelled makes the vault trade", () => {
  const long = async () => {
    const r = await ready();
    r.nado.position = x(40);
    r.nado.vQuote = x(-40_000);
    r.chain.snap.cutoffSec = Math.floor(r.service.now() / 1000) - 1;
    r.advance(31_000);
    return r;
  };
  const owed = (r: Rig) => r.service.cache.get(VAULT)!.owedX18;
  it("a request for the next epoch closes nothing after the cutoff, and is still reported", async () => {
    const r = await long();
    r.requestRedeem(15_000n * ONE, 2);
    await r.tick();
    assert.equal(owed(r), 0n);
    assert.ok(r.service.cache.get(VAULT)!.requestedX18 > x(15_000));
    assert.equal(r.nado.position, x(40));
    assert.equal(r.nado.executes.length, 0);
  });
  it("a request locked in the current epoch does", async () => {
    const r = await long();
    r.requestRedeem(15_000n * ONE, 1);
    await r.tick();
    assert.equal(r.nado.position, x(40), "figures of one moment are not enough");
    r.advance(16_000);
    await r.tick();
    assert.ok(r.nado.position < x(40));
  });
  it("the two are told apart in one vault", async () => {
    const r = await long();
    r.requestRedeem(1000n * ONE, 1, A);
    r.requestRedeem(15_000n * ONE, 2, B);
    await r.tick();
    assert.equal(owed(r), x(1022));
  });
  it("before the cutoff nothing is final; the cutoff itself comes from the contract", async () => {
    const r = await long(),
      now = Math.floor(r.service.now() / 1000);
    r.requestRedeem(15_000n * ONE, 1);
    for (const min of [5, 15]) {
      r.chain.snap.cutoffSec = now + min * 60;
      await r.tick();
      assert.equal(owed(r), 0n);
    }
    r.advance(15 * 60_000 + 1000);
    await r.tick();
    assert.ok(owed(r) > 0n);
  });
  it("waits until the index has passed the cutoff, so a last-second cancel is seen first", async () => {
    const r = await long();
    r.db.setKv("indexed_time", String(r.chain.snap.cutoffSec - 3));
    r.index.stuck = true;
    r.requestRedeem(15_000n * ONE, 1);
    await r.tick();
    assert.equal(owed(r), 0n);
    r.index.stuck = false;
    await r.tick();
    assert.ok(owed(r) > 0n);
  });
  it("settled but unpaid shares are final in every batch, not only the oldest", async () => {
    const r = await long();
    r.requestRedeem(1000n * ONE, 1, A);
    r.event("EpochSettled", { epoch: "1" });
    r.requestRedeem(500n * ONE, 2, B);
    r.event("EpochSettled", { epoch: "2" });
    Object.assign(r.chain.snap, {
      currentEpoch: 3,
      queuedShares: 1000n * ONE,
      cutoffSec: Math.floor(r.service.now() / 1000) + 600,
    });
    await r.tick();
    assert.equal(owed(r), x(1527));
  });
  it("right after a settle the index has not seen, only the contract's own figure counts", async () => {
    const r = await long();
    r.requestRedeem(1000n * ONE, 1, A);
    Object.assign(r.chain.snap, {
      currentEpoch: 2,
      pendingRedeemShares: 15_000n * ONE,
      queuedShares: 100n * ONE,
    });
    await r.tick();
    assert.equal(owed(r), x(113));
  });
  it("the ledger follows moves, cancels, partial payments and restarts", () => {
    const db = new Db(":memory:");
    let b = 0;
    const l = new Ledger(db);
    const ev = (name: string, epoch: number, account: string | null, shares: bigint) =>
      db.addEvent({
        block: ++b,
        logIndex: 0,
        address: VAULT,
        vault: VAULT,
        name,
        args: { shares: shares.toString() },
        tx: "0x",
        time: 1,
        account,
        epoch,
      });
    ev("RedeemRequested", 1, A, 10n);
    ev("RedeemRequested", 1, A, 5n);
    ev("RedeemRequested", 1, B, 7n);
    assert.deepEqual(l.redemptions(VAULT, 1), { queued: 0n, open: 22n });
    ev("RedeemRequested", 2, A, 1n);
    assert.deepEqual(l.redemptions(VAULT, 1), { queued: 0n, open: 7n }); // adding moves the whole request
    ev("EpochSettled", 1, null, 0n);
    assert.equal(l.redemptions(VAULT, 1), null);
    assert.deepEqual(l.redemptions(VAULT, 2), { queued: 7n, open: 16n });
    ev("RedemptionPaid", 1, null, 4n);
    ev("RedeemRequested", 2, B, 2n);
    ev("RedeemCancelled", 2, A, 16n);
    assert.deepEqual(l.redemptions(VAULT, 2), { queued: 3n, open: 2n });
    assert.deepEqual(new Ledger(db).redemptions(VAULT, 2), { queued: 3n, open: 2n });
  });
});

describe("the public status", () => {
  it("does not say whom the operator is watching", async () => {
    const r = await ready();
    for (const c of ["COUNTERPARTY_LOSS", "DISK_LOW", "SMALL_MARKET_POSITION"])
      r.db.alert(1, null, c, `told about ${VAULT}`);
    const shown = (await get(r, "/status")).alerts.map((a: { code: string }) => a.code);
    assert.deepEqual(shown, ["DISK_LOW"]);
    assert.equal(r.db.alerts(null, 50).length, 3);
    for (const p of [`/vaults/${VAULT}`, `/vaults/${VAULT}/risk`, `/vaults/${VAULT}/events`, "/health"])
      assert.doesNotMatch(JSON.stringify(await get(r, p)), /told about/);
  });
});

describe("a vault that cannot pay Nado's fee", () => {
  const broke = async (env: Record<string, string> = {}, live = true) => {
    const r = await ready({ env, live });
    r.requestRedeem(5000n * ONE);
    r.event("EpochSettled", { epoch: "1" });
    Object.assign(r.chain.snap, {
      queuedShares: 5000n * ONE,
      currentEpoch: 2,
      cash: 500_000n,
      cutoffSec: 2 ** 40,
    });
    r.chain.reverts.delete("retryWithdrawal");
    r.chain.reverts.add("settle");
    r.chain.keeperUsdt = 100n * U;
    r.advance(31_000);
    return r;
  };
  const codes = (r: Rig) => r.db.alerts(VAULT, 50).map((a) => a.code);
  it("is reported and alerted, also during the hour in which the contract refuses a retry", async () => {
    const r = await broke();
    r.chain.retryRefusal = "NotReady";
    await r.tick();
    assert.equal(r.keeper.state(VAULT).failedWithdrawal, true);
    assert.ok(codes(r).includes("WITHDRAWAL_NO_FEE_CASH"));
    assert.equal(r.chain.sent.length, 0);
    const v = await get(r, `/vaults/${VAULT}`),
      st = (await get(r, "/status")).vaults[0];
    assert.deepEqual(
      [v.exitFunding.state, v.exitFunding.failed, v.exitFunding.reason, v.exitFunding.unpaidShares],
      ["no_fee_cash", true, "NotReady", (5000n * ONE).toString()],
    );
    assert.equal(st.failedWithdrawal, true);
    assert.equal(st.exitFunding.state, "no_fee_cash");
  });
  it("gets exactly one fee, for itself only, and nothing is left approved", async () => {
    const r = await broke();
    await r.tick();
    assert.deepEqual(r.chain.sent, [{ fn: "approveFee", amount: U }, { fn: "retryWithdrawal" }]);
    assert.equal(r.chain.allowance, 0n);
    assert.equal(r.chain.keeperUsdt, 99n * U);
    assert.equal(r.db.feeSpent(0), U);
  });
  it("the vault's daily cap holds", async () => {
    const r = await broke({ KEEPER_FEE_VAULT_DAILY_CAP_USDT0: "2" });
    for (let i = 0; i < 4; i++) {
      await r.tick();
      r.advance(3_600_000);
    }
    assert.equal(sent(r, "retryWithdrawal").length, 2);
    assert.ok(codes(r).includes("KEEPER_FEE_CAP"));
    r.advance(86_400_000);
    await r.tick();
    assert.equal(sent(r, "retryWithdrawal").length, 3);
  });
  it("the total daily cap counts other vaults, and zero switches paying off", async () => {
    const r = await broke({ KEEPER_FEE_DAILY_CAP_USDT0: "2" });
    r.db.addFeeSpend(FACTORY, r.service.now(), 2n * U);
    await r.tick();
    assert.equal(r.chain.sent.length, 0);
    const z = await broke({ KEEPER_FEE_DAILY_CAP_USDT0: "0" });
    await z.tick();
    assert.equal(z.chain.sent.length, 0);
    assert.equal(z.keeper.state(VAULT).failedWithdrawal, true);
  });
  it("says so when the keeper has no USDT0", async () => {
    const r = await broke();
    r.chain.keeperUsdt = 0n;
    await r.tick();
    assert.ok(codes(r).includes("KEEPER_NO_USDT0"));
    assert.equal(r.chain.sent.length, 0);
    assert.equal(r.db.feeSpent(0), 0n);
  });
  it("takes the approval back when the vault then refuses", async () => {
    const r = await broke();
    r.chain.onSend = (c) => {
      if (c.fn === "approveFee" && c.amount > 0n) r.chain.retryRefusal = "NothingToWithdraw";
    };
    await r.tick();
    assert.deepEqual(r.chain.sent, [
      { fn: "approveFee", amount: U },
      { fn: "approveFee", amount: 0n },
    ]);
    assert.equal(r.db.feeSpent(0), 0n);
  });
  it("an approval that was never confirmed is not repeated, and stays counted", async () => {
    const r = await broke(),
      real = r.chain.send;
    r.chain.send = async (v, c) => {
      if (c.fn === "approveFee") {
        await real(v, c);
        throw new Error("timeout");
      }
      return real(v, c);
    };
    await r.keeper.tick();
    assert.equal(r.db.feeSpent(0), U);
    r.advance(61_000);
    await r.tick();
    assert.deepEqual(
      r.chain.sent.map((c) => c.fn),
      ["approveFee", "retryWithdrawal"],
    );
    assert.equal(r.db.feeSpent(0), U);
  });
  it("does not pay for a request Nado would drop", async () => {
    const r = await broke();
    r.nado.withdrawableCap = 0n;
    await r.tick();
    assert.equal(r.chain.sent.length, 0);
  });
  it("money that arrived and waits for the next settle is not a failure; money that did not arrive is", async () => {
    const r = await broke();
    r.chain.retryRefusal = "NotReady";
    r.chain.snap.cash = 5060n * U;
    await r.tick();
    assert.equal(r.keeper.state(VAULT).exit.state, "arrived");
    assert.equal(r.keeper.state(VAULT).failedWithdrawal, false);
    r.chain.snap.cash = 9n * U;
    await r.tick();
    assert.equal(r.keeper.state(VAULT).exit.state, "retry_wait");
    assert.equal(r.keeper.state(VAULT).failedWithdrawal, true);
    assert.ok(codes(r).includes("WITHDRAWAL_FAILED"));
    r.chain.snap.inFlight = true;
    await r.tick();
    assert.equal(r.keeper.state(VAULT).failedWithdrawal, false);
  });
});

describe("auto-exit spam", () => {
  const plant = (r: Rig, from: number, n: number) => {
    for (let i = 0; i < n; i++)
      r.event("AutoExitSet", {
        account: acct(from + i),
        stopLossPrice: (PRICE1 * 1000n).toString(),
        takeProfitPrice: "0",
      });
  };
  const exits = (r: Rig) => sent(r, "triggerAutoExit").map((c) => (c as { account: string }).account);
  const armed = async (o: Parameters<typeof rig>[0] = {}) => {
    const r = await ready(o);
    r.chain.reverts.delete("triggerAutoExit");
    r.advance(31_000);
    return r;
  };
  it("3,000 empty accounts cost one balance request a tick and no simulation; settle comes first", async () => {
    const r = await armed();
    plant(r, 1000, 3000);
    r.chain.snap.pendingDepositAssets = 100n * U;
    let sims = 0;
    const real = r.chain.simulate;
    r.chain.simulate = async (v, c) => {
      if (c.fn === "triggerAutoExit") {
        sims++;
        r.advance(100);
      }
      return real(v, c);
    };
    const t = r.service.now();
    await r.tick();
    assert.equal(sims, 0);
    assert.equal(r.chain.balanceReads.length, 1);
    assert.ok(r.service.now() - t < 5000);
    assert.equal(sent(r, "settle").length, 1);
    assert.ok((await r.submit()).accepted);
  });
  it("a holder behind the spam is still found, and at once if they deposited", async () => {
    const r = await armed();
    plant(r, 1000, 1000);
    plant(r, 1, 2);
    r.event("DepositRequested", { account: acct(1), epoch: "1", assets: (50n * U).toString() });
    r.chain.shares.set(acct(1), 50n * ONE);
    r.chain.shares.set(acct(2), 50n * ONE);
    await r.tick();
    assert.deepEqual(exits(r), [acct(1)]);
    for (let i = 0; i < 6 && exits(r).length < 2; i++) {
      r.advance(5000);
      await r.tick();
    }
    assert.ok(exits(r).includes(acct(2)));
  });
  it("a holder whose stop is hit later goes ahead of spam that was already looked at", async () => {
    const r = await armed();
    r.event("AutoExitSet", { account: A, stopLossPrice: (PRICE1 / 2n).toString(), takeProfitPrice: "0" });
    r.chain.shares.set(A, 50n * ONE);
    plant(r, 1000, 200);
    await r.tick();
    assert.deepEqual(exits(r), []);
    r.advance(61_000);
    r.chain.snap.sharePrice = PRICE1 / 2n;
    await r.tick();
    assert.deepEqual(exits(r), [A]);
  });
  it("dust is skipped; many small holders do not block a big one, and the oldest get their turn", async () => {
    const r = await armed();
    plant(r, 1000, 40);
    for (let i = 0; i < 40; i++) r.chain.shares.set(acct(1000 + i), i < 20 ? ONE / 2n : 2n * ONE);
    plant(r, 5, 1);
    r.chain.shares.set(acct(5), 9000n * ONE);
    await r.tick();
    assert.equal(exits(r)[0], acct(5));
    assert.equal(exits(r).length, 5);
    for (let i = 0; i < 4; i++) {
      r.advance(5000);
      await r.tick();
    }
    assert.equal(new Set(exits(r)).size, 21);
    assert.ok(exits(r).every((a) => Number(BigInt(a)) >= 1020 || a === acct(5)));
  });
  it("429 on balances or exits never reaches settle, the vault's state or other holders for long", async () => {
    const r = await armed();
    plant(r, 1000, 50);
    for (let i = 0; i < 50; i++) r.chain.shares.set(acct(1000 + i), 5n * ONE);
    r.chain.snap.pendingDepositAssets = 100n * U;
    let tries = 0;
    const real = r.chain.simulate;
    r.chain.simulate = async (v, c) => {
      if (c.fn === "triggerAutoExit") {
        tries++;
        throw new Error("429 Too Many Requests");
      }
      return real(v, c);
    };
    await r.tick();
    assert.equal(tries, 2);
    assert.equal(sent(r, "settle").length, 1);
    assert.equal(r.db.vault(VAULT)!.lastError, null);
    await r.tick();
    assert.equal(tries, 2, "paused");
    assert.ok(r.db.alerts(VAULT, 9).some((a) => a.code === "AUTO_EXIT_DELAYED"));
    r.chain.simulate = real;
    r.advance(31_000);
    await r.tick();
    assert.equal(exits(r).length, 5);
    const q = await armed();
    plant(q, 1000, 50);
    q.chain.snap.pendingDepositAssets = 100n * U;
    q.chain.shareBalances = async () => {
      throw new Error("429 Too Many Requests");
    };
    await q.tick();
    assert.equal(sent(q, "settle").length, 1);
  });
  it("one failing account does not stop the others", async () => {
    const r = await armed();
    plant(r, 1000, 3);
    for (let i = 0; i < 3; i++) r.chain.shares.set(acct(1000 + i), BigInt(9 - i) * ONE);
    const real = r.chain.simulate;
    r.chain.simulate = async (v, c) => {
      if (c.fn === "triggerAutoExit" && c.account === acct(1000)) throw new Error("timeout");
      return real(v, c);
    };
    await r.tick();
    assert.deepEqual(exits(r), [acct(1001), acct(1002)]);
  });
  it("old Nado state pauses the vault without blaming the account", async () => {
    const r = await armed();
    plant(r, 1000, 1);
    r.chain.shares.set(acct(1000), 5n * ONE);
    const real = r.chain.simulate;
    r.chain.simulate = async (v, c) => (c.fn === "triggerAutoExit" ? "StalePrice" : real(v, c));
    await r.tick();
    r.chain.simulate = real;
    r.advance(31_000);
    await r.tick();
    assert.deepEqual(exits(r), [acct(1000)]);
  });
  it("the time limit of a tick holds even if every send is slow", async () => {
    const r = await armed();
    plant(r, 1000, 5);
    for (let i = 0; i < 5; i++) r.chain.shares.set(acct(1000 + i), 5n * ONE);
    r.chain.onSend = () => r.advance(8000);
    await r.tick();
    assert.equal(exits(r).length, 2);
  });
});

describe("a vault with an unknown signer", () => {
  const flagged = async () => {
    const r = await ready();
    r.nado.linked = FACTORY;
    r.advance(31_000);
    await r.tick();
    return r;
  };
  it("is marked on every endpoint that lists it", async () => {
    const r = await flagged();
    for (const v of [
      await get(r, `/vaults/${VAULT}`),
      (await get(r, "/vaults")).vaults[0],
      (await get(r, "/status")).vaults[0],
    ]) {
      assert.equal(v.refuseDeposits, true);
      assert.equal(v.refuseDepositsReasons[0].code, "UNEXPECTED_SIGNER");
      assert.equal(v.mode, "halted");
    }
  });
  it("stays marked while Nado is unreachable", async () => {
    const r = await flagged();
    r.nado.down = true;
    const v = await get(r, `/vaults/${VAULT}`);
    assert.equal(v.mode, "halted");
    assert.equal(v.reasons[0].code, "UNEXPECTED_SIGNER");
    assert.equal(v.refuseDeposits, true);
  });
  it("a healthy vault is open; one that could not be checked is not", async () => {
    const r = await ready();
    assert.equal((await get(r, `/vaults/${VAULT}`)).refuseDeposits, false);
    r.advance(121_000);
    assert.equal((await get(r, `/vaults/${VAULT}`)).refuseDepositsReasons[0].code, "STATE_UNKNOWN");
    assert.equal((await get(rig(), `/vaults/${VAULT}`)).refuseDeposits, true);
  });
  it("gets no order signed even if the flag arrives after the decision, and no USDT0 approved", async () => {
    const r = await ready(),
      c = r.service.cache.get(VAULT)!;
    c.unexpectedSigner = true;
    const v = r.db.vault(VAULT)!,
      o = await r.service.place(v, {
        id: "x",
        source: "trader",
        oracleX18: x(1000),
        req: {
          productId: 2,
          isBuy: true,
          priceX18: x(1000),
          amountX18: x(1),
          orderType: 1,
          reduceOnly: false,
          expirationSec: 2 ** 33,
        },
      });
    assert.equal(o.status, "failed");
    assert.equal(r.nado.executes.length, 0);
    const b = await flagged();
    b.advance(31_000);
    b.requestRedeem(5000n * ONE);
    Object.assign(b.chain.snap, { queuedShares: 5000n * ONE, cash: 0n });
    b.chain.reverts.delete("retryWithdrawal");
    b.chain.reverts.add("settle");
    b.chain.keeperUsdt = 100n * U;
    await b.tick();
    assert.equal(b.keeper.state(VAULT).exit.state, "no_fee_cash");
    assert.equal(sent(b, "approveFee").length, 0);
  });
});

describe("a settlement that keeps being refused", () => {
  const FAIL = "ERC20: something in Nado reverts",
    codes = (r: Rig) => r.db.alerts(VAULT, 200).map((a) => a.code),
    failing = (r: Rig) =>
      r.db
        .alerts(VAULT, 200)
        .filter((a) => a.code === "SETTLE_FAILING")
        .map((a) => a.message);
  /** A long of $10,000 on $20,000, and an exit small enough to need nothing closed. */
  const stuck = async (o: Parameters<typeof rig>[0] = {}) => {
    const r = await ready(o);
    if (o.live === false) r.nado.position = x(10);
    else assert.ok((await r.submit()).accepted);
    assert.equal(r.nado.position, x(10));
    r.nado.realBook = true;
    await r.tick();
    r.nado.executes.length = 0;
    r.requestRedeem(100n * ONE);
    r.chain.snap.cutoffSec = Math.floor(r.service.now() / 1000) - 901;
    r.chain.settleRefusal = FAIL;
    r.advance(31_000);
    return r;
  };
  // The quota is emptied each time, as it runs on real time.
  const passes = async (r: Rig, n: number) => {
    for (let i = 0; i < n; i++) {
      (r.client.budget as unknown as { log: unknown[] }).log = [];
      await r.keeper.tick();
      r.advance(31_000);
    }
  };
  it("is told after two minutes; after ten the positions are closed the ordinary way, and nothing may be opened", async () => {
    const r = await stuck();
    await passes(r, 3);
    assert.deepEqual(failing(r), []);
    await passes(r, 1);
    assert.equal(failing(r).length, 1);
    assert.match(failing(r)[0]!, /something in Nado reverts.*Exits are waiting/);
    await passes(r, 15);
    assert.equal(r.nado.position, x(10));
    assert.equal(r.nado.executes.length, 0);
    assert.ok((await r.submit({ amountX18: x(1) })).accepted, "until then trading goes on");
    r.nado.executes.length = 0;
    const had = r.nado.position;
    await passes(r, 2);
    assert.ok(r.nado.position < had);
    assert.equal(r.chain.refusals, 1);
    assert.ok(r.nado.executes.every((e) => e.kind === "place_order"));
    assert.ok(failing(r).some((m) => /being closed now/.test(m)));
    const no = await r.submit({ amountX18: x(1) });
    assert.equal(no.accepted, false);
    assert.match(
      JSON.stringify(no, (_, z) => (typeof z === "bigint" ? String(z) : z)),
      /REDUCE_ONLY_MODE/,
    );
    const v = await get(r, `/vaults/${VAULT}`);
    assert.equal(v.refuseDeposits, true);
    assert.ok(v.refuseDepositsReasons.some((w: { code: string }) => w.code === "SETTLE_FAILING"));
    await passes(r, 40);
    assert.equal(r.nado.position, 0n);
    // Flat now, and it settles: everything is as before.
    r.chain.settleRefusal = null;
    r.chain.onSend = (c) => {
      if (c.fn === "settle")
        Object.assign(r.chain.snap, { currentEpoch: 2, pendingRedeemShares: 0n, cutoffSec: 2 ** 40 });
    };
    await passes(r, 3);
    assert.equal(sent(r, "settle").length, 1);
    assert.equal(r.keeper.state(VAULT).failing, null);
    assert.equal(r.db.kv(`settle_failing:${VAULT}`), null);
    assert.ok((await r.submit()).accepted);
  });
  it("an RPC that does not answer is no refusal, however long it lasts, and adds nothing to the count", async () => {
    const r = await stuck();
    r.chain.settleRefusal = null;
    const real = r.chain.simulate;
    r.chain.simulate = async (v, c) => {
      if (c.fn === "settle") throw new Error("connect ETIMEDOUT");
      return real(v, c);
    };
    await passes(r, 60);
    assert.equal(r.nado.position, x(10));
    assert.deepEqual(failing(r), []);
    assert.equal(r.keeper.state(VAULT).failing, null);
    r.chain.down = true;
    await passes(r, 60);
    r.chain.down = false;
    assert.equal(r.nado.position, x(10));
    assert.equal(r.nado.executes.length, 0);
    r.chain.simulate = real;
    r.chain.settleRefusal = FAIL;
    await passes(r, 10);
    const n = r.keeper.state(VAULT).failing!.n;
    r.chain.down = true;
    await passes(r, 60);
    r.chain.down = false;
    assert.equal(r.keeper.state(VAULT).failing!.n, n);
    assert.equal(r.nado.position, x(10));
  });
  it("one RPC's word is not enough to close anything", async () => {
    for (const agree of [false, null]) {
      const r = await stuck();
      r.chain.agree = agree;
      await passes(r, 40);
      assert.equal(r.nado.position, x(10));
      assert.ok(failing(r).length >= 1);
      assert.ok(r.chain.refusals > 1);
      r.chain.agree = true;
      await passes(r, 2);
      assert.ok(r.nado.position < x(10));
    }
  });
  it("ordinary refusals close nothing; one that lasts more than an hour is told", async () => {
    for (const why of ["NotReady", "StalePrice", "InFlight", "WrongStatus"]) {
      const r = await stuck();
      r.chain.settleRefusal = why;
      await passes(r, 60);
      assert.deepEqual(failing(r), []);
      await passes(r, 70);
      assert.match(failing(r).at(-1)!, new RegExp(why));
      assert.equal(r.nado.position, x(10));
      assert.equal(r.keeper.state(VAULT).failing, null);
    }
  });
  it("too much gas counts as a refusal", async () => {
    const r = await stuck();
    r.chain.settleRefusal = "GasTooHigh";
    await passes(r, 22);
    assert.ok(r.nado.position < x(10));
  });
  it("with only deposits waiting it is told, and nothing is closed", async () => {
    const r = await stuck();
    r.chain.snap.pendingRedeemShares = 0n;
    r.chain.snap.pendingDepositAssets = 100n * U;
    await passes(r, 40);
    assert.match(failing(r).at(-1)!, /Deposits are waiting/);
    assert.equal(r.nado.position, x(10));
    assert.equal(r.keeper.state(VAULT).failing!.closing, false);
  });
  it("a restart remembers it", async () => {
    const r = await stuck();
    await passes(r, 21);
    assert.equal(r.keeper.state(VAULT).failing!.closing, true);
    const { Keeper } = await import("../src/keeper.ts"),
      again = new Keeper(r.service, { sync: async () => undefined });
    assert.equal(again.state(VAULT).failing!.closing, true);
  });
  it("DRY_RUN closes nothing", async () => {
    const r = await stuck({ live: false });
    await passes(r, 40);
    assert.equal(r.nado.position, x(10));
    assert.equal(r.nado.executes.length, 0);
  });
  it("a vault whose value cannot be computed on chain is not left alone: only closing is allowed, exits are looked after, and the last price stands in", async () => {
    const r = await stuck();
    await r.keeper.tick();
    r.advance(31_000);
    r.chain.unreadable = true;
    const rows = r.db.equitySince(VAULT, 0).length;
    await passes(r, 2);
    assert.equal(r.keeper.lastError, null);
    assert.ok(codes(r).includes("VAULT_UNREADABLE"));
    assert.equal(r.service.cache.get(VAULT)!.snapshot.sharePrice, PRICE1);
    assert.equal(r.db.equitySince(VAULT, 0).length, rows, "no history from a guess");
    assert.equal((await r.submit({ amountX18: x(1) })).accepted, false);
    assert.equal(r.nado.position, x(10));
    await passes(r, 60);
    assert.equal(r.nado.position, 0n);
    r.chain.unreadable = false;
    r.chain.settleRefusal = null;
    await passes(r, 1);
    assert.equal(sent(r, "settle").length, 1);
  });
  it("without any known price such a vault is an error, as before", async () => {
    const r = rig();
    r.chain.unreadable = true;
    await r.keeper.tick();
    assert.match(r.keeper.lastError ?? "", /could not be read/);
    assert.ok(codes(r).includes("VAULT_UNREADABLE"));
  });
});

describe("tokens somebody sent to the vault's account at Nado", () => {
  /** WETH worth `usd` at $1,500. */
  // the list of markets is read every half minute
  const gift = (r: Rig, usd: number, o: Partial<Other> = {}) => {
    r.nado.others.set(
      3,
      other({
        symbol: "WETH",
        oracle: x(1500),
        spreadBps: 4,
        size: x(5),
        position: x(usd / 1500),
        spot: true,
        ...o,
      }),
    );
    r.advance(31_000);
  };
  const sales = (r: Rig) =>
    r.nado.executes
      .filter((e) => e.kind === "place_order" && e.body.product_id === 3)
      .map(
        (e) =>
          e.body as {
            spot_leverage?: boolean;
            order: { amount: string; priceX18: string; appendix: string; expiration: string };
          },
      );
  const codes = (r: Rig) => r.db.alerts(VAULT, 200).map((a) => a.code),
    balance = (r: Rig) => r.nado.others.get(3)!.position;
  const passes = async (r: Rig, n: number, ms = 31_000) => {
    for (let i = 0; i < n; i++) {
      (r.client.budget as unknown as { log: unknown[] }).log = [];
      await r.tick();
      r.advance(ms);
    }
  };
  it("a closing vault sells $45 of WETH, reduce-only and without borrowing, near the oracle, and is flat", async () => {
    const r = await ready({ status: "Closing" });
    r.nado.realBook = true;
    gift(r, 45);
    await passes(r, 1);
    assert.equal(sales(r).length, 1);
    const o = sales(r)[0]!;
    assert.equal(o.order.amount, String(-x(0.03)));
    assert.equal(o.spot_leverage, false);
    assert.equal((BigInt(o.order.appendix) >> 11n) & 1n, 1n);
    assert.equal((BigInt(o.order.appendix) >> 9n) & 3n, 1n);
    assert.ok(BigInt(o.order.priceX18) >= (x(1500) * 9966n) / 10_000n && BigInt(o.order.priceX18) <= x(1500));
    assert.equal(balance(r), 0n);
    await passes(r, 5);
    assert.equal(sales(r).length, 1);
  });
  it("it is no trade of the vault: no order, fill, position, loss or flag, also after a restart of the archive", async () => {
    const r = await ready();
    r.nado.archiveLagMs = 5000;
    gift(r, 450);
    await passes(r, 4);
    assert.equal(balance(r), 0n);
    assert.deepEqual(r.db.liveOrders(VAULT), []);
    assert.equal(r.db.fillCount(VAULT), 0);
    assert.equal(r.db.positions(VAULT).get(3), undefined);
    assert.equal(r.db.all("SELECT * FROM spot_fills").length, 1);
    assert.equal(r.db.vault(VAULT)!.foreignFlag, false);
    assert.equal(r.keeper.state(VAULT).unconfirmed, false);
    assert.equal(r.db.relayCostSince(VAULT, 0), 0n);
    assert.ok(codes(r).includes("SPOT_SOLD"));
    assert.ok(!codes(r).includes("FILLS_UNCONFIRMED"));
    assert.ok((await r.submit()).accepted);
  });
  it("a trader still cannot place any spot order, not even to sell what is there", async () => {
    const r = await ready();
    r.chain.snap.allowedProducts = [2, 3];
    await r.tick();
    gift(r, 450, { status: "not_tradable" });
    await passes(r, 1);
    r.nado.others.get(3)!.status = "live";
    const had = balance(r);
    for (const over of [
      { isBuy: false, amountX18: x(0.3), priceX18: x(1495), reduceOnly: true },
      { isBuy: false, amountX18: x(0.3), priceX18: x(1495) },
      { isBuy: true, amountX18: x(0.3), priceX18: x(1505) },
      { isBuy: true, amountX18: x(0.3), priceX18: x(1400), orderType: 3 as const },
    ]) {
      const out = await r.submit({ productId: 3, ...over }).catch((e: { code: string }) => e);
      assert.ok(!("accepted" in out) || out.accepted === false, String(over.priceX18));
    }
    assert.equal(sales(r).length, 0);
    assert.equal(balance(r), had);
  });
  it("never buys, never touches a debt, dust, or a market that is closed; never more than is there", async () => {
    const r = await ready();
    gift(r, -450);
    await passes(r, 3);
    gift(r, 0.9);
    await passes(r, 3);
    gift(r, 450, { status: "not_tradable" });
    await passes(r, 3);
    assert.equal(sales(r).length, 0);
    assert.ok(codes(r).includes("SPOT_NOT_SOLD"));
    const q = await ready();
    gift(q, 450, { position: x(0.3) + 123_456n });
    await passes(q, 2);
    assert.equal(sales(q)[0]!.order.amount, String(-x(0.3)));
    assert.equal(balance(q), 123_456n);
  });
  it("refused by Nado, for example below its minimum: told once, and tried again an hour later", async () => {
    const r = await ready({ status: "Closing" });
    r.nado.spotMinimum = x(100);
    gift(r, 45);
    await passes(r, 60);
    assert.equal(sales(r).length, 1);
    assert.ok(codes(r).includes("SPOT_NOT_SOLD"));
    await passes(r, 65);
    assert.equal(sales(r).length, 2);
    // Somebody adds more of it: then it all goes.
    r.nado.others.get(3)!.position = x(0.1);
    r.advance(3_600_000);
    await passes(r, 3);
    assert.equal(balance(r), 0n);
  });
  it("an answer that never came: nothing is sold twice", async () => {
    for (const next of ["lost", "processed_no_answer"] as const) {
      const r = await ready();
      gift(r, 450);
      r.nado.next = next;
      await passes(r, 1, 1000);
      assert.equal(sales(r).length, 1);
      await passes(r, 4, 1000);
      assert.equal(sales(r).length, 1);
      await passes(r, 3);
      assert.equal(sales(r).length, next === "lost" ? 2 : 1);
      assert.equal(balance(r), 0n);
      assert.equal(r.db.vault(VAULT)!.foreignFlag, false);
    }
  });
  it("without a confirmed price, an unknown signer or a dry run: nothing", async () => {
    const r = await ready();
    gift(r, 450);
    r.nado.archiveDown = true;
    for (let i = 0; i < 3; i++) {
      await r.keeper.tick();
      r.advance(31_000);
    }
    assert.equal(sales(r).length, 0);
    const q = await ready();
    gift(q, 450);
    q.nado.signers.push(("0x" + "77".repeat(20)) as never);
    q.advance(31_000);
    await passes(q, 3);
    assert.equal(sales(q).length, 0);
    const d = await ready({ live: false });
    gift(d, 450);
    await passes(d, 3);
    assert.equal(sales(d).length, 0);
  });
  it("nobody within the band: it widens slowly, never beyond the usual limit", async () => {
    const r = await ready();
    r.nado.realBook = true;
    gift(r, 450, { spreadBps: 400, size: x(5) });
    const real = r.nado.levels.bind(r.nado);
    r.nado.levels = (side, id = 2) =>
      id === 3 ? [[String((x(1500) * BigInt(10_000 + side * 400)) / 10_000n), String(x(5))]] : real(side, id);
    await passes(r, 80);
    assert.ok(balance(r) > 0n);
    const prices = sales(r).map((o) => Number(BigInt(o.order.priceX18) / 10n ** 14n) / 10_000);
    assert.ok(Math.min(...prices) >= 1500 * 0.985 - 0.01, String(Math.min(...prices)));
    assert.ok(prices.at(-1)! < prices[0]!);
  });
  it("a spot trade the relay did not make is somebody else's hand", async () => {
    const r = await ready();
    gift(r, 450, { status: "not_tradable" });
    await r.tick();
    r.nado.fill("0x" + "ee".repeat(32), -x(0.1), x(1500), 3);
    r.advance(31_000);
    await r.keeper.tick();
    assert.equal(r.db.vault(VAULT)!.foreignFlag, true);
  });
});
