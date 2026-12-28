import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { setLogSink } from "../src/log.ts";
import {
  adminActionData,
  cancelIntentData,
  type AdminAction,
  type AdminActionName,
} from "../src/messages.ts";
import { ApiError, livePrice } from "../src/service.ts";
import { ONE } from "../src/units.ts";
import { FACTORY, free, PRICE1, rig, VAULT, ZERO, type Rig } from "./fake.ts";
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

const placed = (r: Rig) => r.nado.executes.filter((e) => e.kind === "place_order").length;
let an = 0n;

const act = async (
  r: Rig,
  action: AdminActionName,
  vault: Address = ZERO,
  over: Partial<AdminAction> = {},
  who = r.chain.ownerKey,
) => {
  const a: AdminAction = {
    action,
    vault,
    reason: "test",
    nonce: ++an,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 60),
    ...over,
  };
  return r.service.admin(a, await who.signTypedData(adminActionData(57073, r.cfg.factory, a)));
};

describe("submitting an intent", () => {
  it("is signed with the vault's own key and filled", async () => {
    const r = await ready(),
      res = await r.submit();
    assert.ok(res.accepted);
    assert.equal(res.order.status, "open");
    assert.equal(r.nado.position, x(10));
  });
  it("is idempotent: the same signed intent is sent to Nado once", async () => {
    const r = await ready(),
      i = r.intent(),
      sig = await r.sign(i);
    const [a, b] = await Promise.all([r.service.submitIntent(i, sig), r.service.submitIntent(i, sig)]);
    assert.ok(a.accepted && b.accepted);
    assert.equal(a.order.digest, b.order.digest);
    assert.equal(placed(r), 1);
  });
  it("refuses a reused nonce with different content", async () => {
    const r = await ready(),
      i = r.intent();
    await r.service.submitIntent(i, await r.sign(i));
    const j = { ...i, amountX18: x(1) };
    await assert.rejects(r.service.submitIntent(j, await r.sign(j)), code("NONCE_USED"));
  });
  it("refuses other signers, tampered content and other vaults", async () => {
    const r = await ready(),
      i = r.intent(),
      sig = await r.sign(i);
    await assert.rejects(
      r.service.submitIntent(i, await r.sign(i, privateKeyToAccount(generatePrivateKey()))),
      code("BAD_SIGNATURE"),
    );
    await assert.rejects(
      r.service.submitIntent({ ...i, priceX18: i.priceX18 + 1n }, sig),
      code("BAD_SIGNATURE"),
    );
    await assert.rejects(r.service.submitIntent({ ...i, vault: FACTORY }, sig), code("UNKNOWN_VAULT"));
    assert.equal(placed(r), 0);
  });
  it("refuses expired and far-future deadlines", async () => {
    const r = await ready();
    await assert.rejects(r.submit({ deadline: 1n }), code("INTENT_EXPIRED"));
    await assert.rejects(r.submit({ deadline: 9_999_999_999n }), code("BAD_INTENT"));
  });
  it("a risk refusal spends the nonce, is recorded, and replays the same answer", async () => {
    const r = await ready(),
      i = r.intent({ priceX18: x(1050) }),
      sig = await r.sign(i);
    for (let k = 0; k < 2; k++) {
      const res = await r.service.submitIntent(i, sig);
      assert.ok(!res.accepted);
      assert.ok(res.decision.violations.some((v) => v.code === "PRICE_BAND_TAKER"));
    }
    assert.equal(r.db.all("SELECT * FROM rejections").length, 1);
    assert.equal(placed(r), 0);
  });
  it("no data, no trade; and the nonce is still free afterwards", async () => {
    const r = await ready(),
      i = r.intent(),
      sig = await r.sign(i);
    r.nado.down = true;
    await assert.rejects(r.service.submitIntent(i, sig), code("DATA_UNAVAILABLE"));
    r.nado.down = false;
    assert.ok((await r.service.submitIntent(i, sig)).accepted);
  });
  it("refuses to trade when the keeper has not looked at the vault recently", async () => {
    const r = await ready();
    r.advance(121_000);
    await assert.rejects(r.submit(), code("DATA_UNAVAILABLE"));
  });
  it("Nado's refusal is reported and frees the budget", async () => {
    const r = await ready();
    r.nado.next = "refuse";
    await assert.rejects(r.submit(), code("NADO_REJECTED"));
    assert.equal(r.db.liveOrders(VAULT).length, 0);
  });
  it("DRY_RUN sends nothing", async () => {
    const r = await ready({ live: false }),
      res = await r.submit();
    assert.ok(res.accepted);
    assert.equal(res.order.status, "dry_run");
    assert.equal(res.order.signature, null);
    assert.equal(r.nado.executes.length, 0);
    await assert.rejects(
      r.client.placeOrder(
        2,
        { sender: "0x", priceX18: 1n, amount: 1n, expiration: 1n, nonce: 1n, appendix: 1n },
        "0x",
      ),
      /DRY_RUN/,
    );
  });
  it("concurrent intents cannot both use the last of the leverage", async () => {
    const r = await ready(),
      out = await Promise.all([r.submit({ amountX18: x(35) }), r.submit({ amountX18: x(35) })]);
    assert.deepEqual(
      out.map((o) => o.accepted),
      [true, false],
    );
  });
});

describe("unknown outcomes and crashes", () => {
  const outcome = async (mode: "lost" | "processed_no_answer") => {
    const r = await ready();
    r.nado.next = mode;
    const res = await r.submit();
    assert.ok(res.accepted);
    assert.equal(res.order.status, "submitting");
    // Until resolved, it counts in full.
    const again = await r.submit({ amountX18: x(55) });
    assert.ok(!again.accepted && again.decision.violations.some((v) => v.code === "LEVERAGE"));
    r.advance(10_000);
    await r.tick();
    r.advance(16_000);
    await r.tick();
    return r.db.order(res.order.digest)!;
  };
  it("order never arrived: resolved as failed, never resent", async () =>
    assert.equal((await outcome("lost")).status, "failed"));
  it("order was filled but the answer was lost: found and counted", async () => {
    const o = await outcome("processed_no_answer");
    assert.equal(o.status, "filled");
    assert.equal(o.filledX18, x(10));
  });
  it("restart after a crash keeps nonces, budgets, orders and the kill switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-")),
      dbPath = join(dir, "r.db");
    after(() => rmSync(dir, { recursive: true, force: true }));
    const a = await ready({ dbPath }),
      i = a.intent(),
      sig = await a.sign(i);
    a.nado.next = "processed_no_answer";
    await a.service.submitIntent(i, sig);
    await act(a, "kill");
    a.db.close();
    const b = rig({ dbPath, trader: a.trader, nado: a.nado, chain: a.chain });
    assert.equal(b.service.killSwitch().active, true);
    const replay = await b.service.submitIntent(i, sig);
    assert.ok(replay.accepted);
    assert.equal(placed(b), 1);
    b.advance(10_000);
    await b.tick();
    b.advance(16_000);
    await b.tick();
    assert.equal(b.db.orders(VAULT, 9)[0]!.status, "filled");
    b.db.close();
  });
  it("an empty database does not trust fills it never made: reduce-only until the owner clears it", async () => {
    const r = await ready();
    r.nado.fill("0x" + "cd".repeat(32), x(1), x(1000));
    r.advance(31_000);
    await r.tick();
    const res = await r.submit();
    assert.ok(!res.accepted);
    assert.equal(res.decision.mode, "reduce_only");
    r.advance(1500);
    await act(r, "resume_vault", VAULT);
    await r.tick();
    assert.ok((await r.submit({ amountX18: x(1) })).accepted);
  });
});

describe("cancels", () => {
  const cancel = async (r: Rig, digests: Hex[], who = r.trader) => {
    const c = {
      vault: VAULT,
      digests,
      nonce: ++an,
      deadline: BigInt(Math.floor(r.service.now() / 1000) + 30),
    };
    return r.service.submitCancel(c, await who.signTypedData(cancelIntentData(57073, r.cfg.factory, c)));
  };
  const rest = (r: Rig) => r.submit({ orderType: 3, priceX18: x(999) });
  it("by digest and all, also while killed", async () => {
    const r = await ready(),
      o = await rest(r);
    assert.ok(o.accepted);
    await rest(r);
    assert.equal(r.nado.orders.length, 2);
    r.db.setKv("kill", JSON.stringify({ reason: "x", since: 1 }));
    assert.deepEqual(await cancel(r, [o.order.digest]), [o.order.digest]);
    assert.equal(r.nado.orders.length, 1);
    await cancel(r, []);
    assert.equal(r.nado.orders.length, 0);
  });
  it("only by the trader", async () => {
    const r = await ready();
    await rest(r);
    await assert.rejects(cancel(r, [], privateKeyToAccount(generatePrivateKey())), code("BAD_SIGNATURE"));
  });
});

describe("admin", () => {
  it("only the current on-chain owner, and rights follow ownership at once", async () => {
    const r = await ready(),
      old = r.chain.ownerKey;
    await act(r, "kill");
    assert.equal(r.service.killSwitch().active, true);
    r.chain.ownerKey = privateKeyToAccount(generatePrivateKey());
    await assert.rejects(act(r, "resume", ZERO, {}, old), code("BAD_SIGNATURE"));
    await act(r, "resume");
    assert.equal(r.service.killSwitch().active, false);
  });
  it("replay, expiry, unknown vault, unreachable chain", async () => {
    const r = await ready();
    const nonce = 5n * 10n ** 9n;
    await act(r, "kill", ZERO, { nonce });
    await assert.rejects(act(r, "kill", ZERO, { nonce }), code("NONCE_USED"));
    await assert.rejects(act(r, "kill", ZERO, { deadline: 1n }), code("INTENT_EXPIRED"));
    await assert.rejects(act(r, "halt_vault", FACTORY), code("UNKNOWN_VAULT"));
    r.chain.down = true;
    await assert.rejects(act(r, "resume"), code("DATA_UNAVAILABLE"));
  });
  it("kill cancels resting orders and refuses new ones", async () => {
    const r = await ready();
    await r.submit({ orderType: 3, priceX18: x(999) });
    await act(r, "kill");
    await r.service.cancelEverything();
    assert.equal(r.nado.orders.length, 0);
    const res = await r.submit();
    assert.ok(!res.accepted && res.decision.violations[0]!.code === "KILL_SWITCH");
  });
  it("unwind closes positions", async () => {
    const r = await ready();
    await r.submit();
    await act(r, "unwind_vault", VAULT);
    r.advance(20_000);
    await r.tick();
    r.advance(20_000);
    await r.tick();
    r.advance(20_000);
    await r.tick();
    assert.equal(r.nado.position, 0n);
  });
});

describe("a colluding trader against the running relay", () => {
  it("fills at the worst allowed price are charged, noticed and stopped", async () => {
    const r = await ready();
    r.nado.fillAtLimit = true;
    r.nado.counterparty = "0x" + "ee".repeat(20);
    const start = r.nado.equity();
    let stopped = false;
    for (let k = 0; k < 60 && !stopped; k++) {
      const buy = r.nado.position <= 0n,
        res = await r.submit({ isBuy: buy, priceX18: x(buy ? 1002 : 998), amountX18: x(10) });
      stopped = r.db.vault(VAULT)!.cpFlag;
      if (!res.accepted && res.decision.mode === "halted") stopped = true;
      r.advance(31_000);
      await r.tick();
    }
    const fees = r.db.fillsSince(VAULT, 0).reduce((t, f) => t + f.feeX18, 0n),
      lost = start - r.nado.equity() - fees;
    assert.ok(stopped, "the detector should halt the vault");
    assert.ok(r.db.fillsSince(VAULT, 0).length >= 3);
    assert.ok(lost <= (x(20_000) * 100n) / 10_000n, `lost $${Number(lost) / 1e18}`);
  });
  it("trading with the trader's own wallet halts the vault", async () => {
    const r = await ready();
    r.nado.counterparty = r.trader.address.toLowerCase();
    await r.submit();
    await r.tick();
    assert.equal(r.db.vault(VAULT)!.cpFlag, true);
  });
});

describe("keeper: setup", () => {
  it("adds the signer, unlinks and activates, one step at a time", async () => {
    const r = rig({ status: "Setup" }),
      step = () => r.db.vault(VAULT)!.setupStep;
    r.nado.exists = false;
    r.chain.signerOnChain = false;
    await r.tick();
    assert.equal(step(), "awaiting_deposit");
    r.nado.exists = true;
    await r.tick();
    assert.equal(step(), "awaiting_link");
    r.nado.linked = r.setupKey;
    await r.tick();
    assert.deepEqual(r.nado.signers, [r.tradingKey]);
    await r.tick();
    assert.equal(step(), "awaiting_signer");
    r.chain.signerOnChain = true;
    await r.tick();
    assert.deepEqual(
      r.chain.sent.map((c) => c.fn),
      ["finishSetup"],
    );
    r.chain.snap.inFlight = true;
    r.advance(16_000);
    await r.tick();
    assert.equal(step(), "unlinking");
    assert.equal(r.chain.sent.length, 1);
    r.chain.snap.inFlight = false;
    r.nado.linked = ZERO;
    await r.tick();
    assert.equal(r.chain.sent.at(-1)!.fn, "activate");
  });
  it("stops at any unknown signer", async () => {
    const r = rig({ status: "Setup" });
    r.nado.signers = [FACTORY];
    await r.tick();
    assert.equal(r.db.vault(VAULT)!.setupStep, "error");
    assert.equal(r.nado.executes.length, 0);
  });
  it("vaults with keys that are not ours are ignored", () => {
    const r = rig();
    r.service.registerVault({
      address: FACTORY,
      trader: VAULT,
      tradingKey: FACTORY,
      setupKey: FACTORY,
      block: 1,
      time: 1,
    });
    assert.equal(r.db.vault(FACTORY), null);
    assert.equal(r.db.alerts(null, 9)[0]!.code, "UNKNOWN_KEYS");
  });
  it("a second vault reusing issued keys is ignored", () => {
    const r = rig();
    r.service.registerVault({
      address: FACTORY,
      trader: r.trader.address.toLowerCase() as Address,
      tradingKey: r.tradingKey,
      setupKey: r.setupKey,
      block: 2,
      time: 2,
    });
    assert.equal(r.db.vault(FACTORY), null);
  });
  it("approvals reuse keys until a vault takes them", async () => {
    const r = rig(),
      t = r.trader.address.toLowerCase() as Address,
      a = await r.service.approve(t, free),
      b = await r.service.approve(t, free);
    assert.equal(a.tradingKey, b.tradingKey);
    assert.notEqual(a.tradingKey, r.tradingKey);
  });
  it("a signer appearing later halts trading", async () => {
    const r = await ready();
    r.nado.linked = FACTORY;
    r.advance(31_000);
    await r.tick();
    const res = await r.submit();
    assert.ok(!res.accepted && res.decision.mode === "halted");
  });
});

describe("keeper: money for exits", () => {
  const redeem = (r: Rig, usd: bigint) => {
    r.advance(31_000);
    /* idle vaults are looked at every 30 s */ r.requestRedeem(usd * ONE);
  };
  it("settles a redemption straight away when the cash is free", async () => {
    const r = await ready();
    redeem(r, 1000n);
    await r.tick();
    assert.equal(r.chain.sent.at(-1)?.fn, "settle");
  });
  it("closes just enough first, then settles; the trader cannot add risk meanwhile", async () => {
    const r = await ready();
    await r.submit({ amountX18: x(50) });
    r.advance(40_000);
    await r.tick();
    r.advance(16_000);
    await r.tick();
    redeem(r, 18_500n);
    r.advance(1000);
    await r.tick();
    assert.ok(!r.chain.sent.some((c) => c.fn === "settle"));
    const res = await r.submit();
    assert.ok(!res.accepted, "adding risk must be refused");
    for (let k = 0; k < 6; k++) {
      r.advance(20_000);
      await r.tick();
    }
    assert.ok(r.nado.position < x(50) && r.nado.withdrawable() >= x(18_500));
    assert.ok(r.chain.sent.some((c) => c.fn === "settle"));
    assert.ok(
      r.db
        .orders(VAULT, 50)
        .filter((o) => o.source === "relay")
        .every((o) => o.reduceOnly && o.orderType === 1 && !o.isBuy),
    );
  });
  it("does not hold exits forever", async () => {
    const r = await ready({ env: { MAX_SETTLE_HOLD_SEC: "60" } });
    await r.submit({ amountX18: x(1) });
    r.nado.withdrawableCap = 0n;
    r.chain.snap.maxLeverageX100 = 500;
    redeem(r, 1000n);
    await r.tick();
    assert.equal(r.chain.sent.length, 0);
    r.advance(61_000);
    await r.tick();
    assert.equal(r.chain.sent.at(-1)?.fn, "settle");
  });
  it("asks again for money that never arrived, at most every ten minutes because each try costs a fee", async () => {
    const r = await ready();
    redeem(r, 1000n);
    r.chain.snap.queuedShares = 1000n * ONE;
    r.chain.snap.cash = 2n * 10n ** 6n;
    r.chain.reverts.delete("retryWithdrawal");
    r.chain.reverts.add("settle");
    await r.tick();
    assert.equal(r.keeper.state(VAULT).failedWithdrawal, true);
    await r.tick();
    r.advance(300_000);
    await r.tick();
    const retries = () => r.chain.sent.filter((c) => c.fn === "retryWithdrawal").length;
    assert.equal(retries(), 1);
    r.advance(301_000);
    await r.tick();
    assert.equal(retries(), 2);
  });
  it("share value uses the contract's scale and nets out cash already in the vault", async () => {
    const r = await ready();
    redeem(r, 1000n);
    await r.tick();
    // 1000 + 1% + 12 the vault refills its fee cash to
    assert.equal(r.service.cache.get(VAULT)!.owedX18, x(1022));
    r.chain.snap.cash = 610n * 10n ** 6n;
    await r.tick();
    // 400 + 1% + 2: the settlement pays 600 and leaves 10, which are refilled to 12
    assert.equal(r.service.cache.get(VAULT)!.owedX18, x(406));
    r.chain.snap.cash = 1010n * 10n ** 6n;
    await r.tick();
    assert.equal(r.service.cache.get(VAULT)!.owedX18, 0n);
  });
  it("a request that can still be cancelled forces no sale and does not stop the trader, but limits new risk", async () => {
    const r = await ready();
    await r.submit({ amountX18: x(10) });
    r.advance(40_000);
    await r.tick();
    r.chain.snap.cutoffSec = Math.floor(r.service.now() / 1000) + 1000;
    redeem(r, 15_000n);
    await r.tick();
    const orders = r.db.orders(VAULT, 99).length;
    assert.equal(r.nado.position, x(10));
    assert.ok((await r.submit({ amountX18: x(1) })).accepted);
    const big = await r.submit({ amountX18: x(10) });
    assert.ok(
      !big.accepted &&
        big.decision.mode === "normal" &&
        big.decision.violations.some((v) => v.code === "LEVERAGE"),
    );
    assert.equal(r.db.orders(VAULT, 99).length, orders + 1);
  });
  it("the live price counts Nado's fees that leavers still owe, as the contract does, and at most a tenth of their shares", async () => {
    const { snap } = (await ready()).chain,
      U = 10n ** 6n,
      close = (a: bigint | null, b: bigint, what: string) => {
        const d = a! - b;
        assert.ok((d < 0n ? -d : d) <= b / 10n ** 12n, `${what}: ${a} is not ${b}`);
      };
    // 19,990 on Nado, 7 here, 3 owed
    Object.assign(snap, { cash: 7n * U, queuedShares: 5000n * ONE, receivable: 3n * U, nav: 20_000n * U });
    close(livePrice(snap, x(19_990)), PRICE1, "nothing has moved");
    close(livePrice(snap, x(17_990)), (PRICE1 * 9n) / 10n, "2,000 lost");
    close(livePrice(snap, x(21_990)), (PRICE1 * 11n) / 10n, "2,000 won");
    // The same for an exit of about 10: of the 3 it covers a tenth of its worth in equity and cash.
    const supply = 20_000n,
      tenth = (10n * 19_997n * U) / supply / 10n,
      nav = 19_997n * U + tenth,
      price = (nav * 10n ** 18n) / supply;
    Object.assign(snap, { queuedShares: 10n * ONE, nav, sharePrice: price });
    close(livePrice(snap, x(19_990)), price, "limited");
    close(
      livePrice(snap, x(9_990)),
      ((9_997n * U + (10n * 9_997n * U) / supply / 10n) * 10n ** 18n) / supply,
      "half lost, and half of the tenth",
    );
    snap.receivable = 0n;
    snap.nav = 19_997n * U;
    close(livePrice(snap, x(19_990)), snap.sharePrice, "nothing owed");
    snap.inFlight = true;
    assert.equal(livePrice(snap, x(19_990)), null);
  });
  it("a withdrawal fee is not recorded as a loss of those who stay", async () => {
    const r = await ready(),
      U = 10n ** 6n;
    r.advance(61_000);
    Object.assign(r.chain.snap, { queuedShares: 5000n * ONE, receivable: 100n * U, cash: 0n });
    r.nado.quote = x(19_900);
    await r.tick(); // ever so many tries: half a percent
    assert.equal(r.db.equitySince(VAULT, 0).at(-1)!.perf, PRICE1);
    assert.equal((await r.service.context(r.service.vault(VAULT))).history.dailyLossBps, 0);
  });
  it("paying leavers out of the vault is not mistaken for a loss", async () => {
    const r = await ready();
    r.advance(61_000);
    r.nado.quote = x(15_000);
    r.chain.snap.cash = 5_000n * 10n ** 6n;
    await r.tick();
    const x1 = await r.submit({ amountX18: x(1) });
    assert.ok(x1.accepted && x1.decision.mode === "normal");
  });
  it("closing: flattens everything", async () => {
    const r = await ready();
    await r.submit();
    r.chain.snap.status = "Closing";
    for (let k = 0; k < 4; k++) {
      r.advance(20_000);
      await r.tick();
    }
    assert.equal(r.nado.position, 0n);
    assert.ok(r.chain.sent.some((c) => c.fn === "settle"));
  });
  it("kill switch does not stop exits", async () => {
    const r = await ready();
    await act(r, "kill");
    redeem(r, 1000n);
    await r.tick();
    assert.equal(r.chain.sent.at(-1)?.fn, "settle");
  });
  it("never settles while Nado has money in flight", async () => {
    const r = await ready();
    redeem(r, 1000n);
    r.chain.snap.inFlight = true;
    await r.tick();
    assert.equal(r.chain.sent.length, 0);
  });
});

describe("keeper: stops", () => {
  it("drawdown stop", async () => {
    const r = await ready();
    r.chain.reverts.delete("triggerDrawdownStop");
    r.chain.snap.sharePrice = (PRICE1 * 69n) / 100n;
    r.nado.quote = x(13_800);
    r.chain.snap.nav = 13_800n * 10n ** 6n;
    r.advance(31_000);
    await r.tick();
    assert.equal(r.chain.sent.at(-1)?.fn, "triggerDrawdownStop");
  });
  it("auto-exit uses the latest setting of each account", async () => {
    const r = await ready(),
      ev = (block: number, account: string, sl: bigint, tp: bigint) =>
        r.db.addEvent({
          block,
          logIndex: 0,
          address: VAULT,
          vault: VAULT,
          name: "AutoExitSet",
          args: { account, stopLossPrice: sl.toString(), takeProfitPrice: tp.toString() },
          tx: "0x",
          time: 1,
          account,
          epoch: null,
        });
    ev(1, FACTORY, PRICE1, 0n);
    ev(2, ZERO, PRICE1 * 2n, 0n);
    ev(3, ZERO, 0n, 0n);
    ev(4, VAULT, 0n, PRICE1 * 3n);
    for (const a of [FACTORY, ZERO, VAULT]) r.chain.shares.set(a, 100n * ONE);
    r.chain.reverts.delete("triggerAutoExit");
    r.advance(31_000);
    await r.tick();
    assert.deepEqual(r.chain.sent, [{ fn: "triggerAutoExit", account: FACTORY }]);
  });
  it("a daily loss stops nothing by default; as an operator's setting it puts the vault in reduce-only", async () => {
    for (const [env, mode] of [
      [{}, "normal"],
      [{ RISK_LIMITS_JSON: '{"maxDailyLossBps":800}' }, "reduce_only"],
    ] as const) {
      const r = rig({ env });
      await r.tick();
      r.advance(61_000);
      r.nado.quote = x(18_000);
      await r.tick();
      const res = await r.submit();
      assert.equal(res.decision.mode, mode);
      assert.equal(res.accepted, mode === "normal");
    }
  });
  it("a price move through a resting order pulls it", async () => {
    const r = await ready();
    await r.submit({ orderType: 3, priceX18: x(999) });
    r.nado.oracle = x(990);
    r.advance(2000);
    await new Promise((z) => setTimeout(z, 1600));
    await r.tick();
    assert.equal(r.nado.orders.length, 0);
  });
  it("one broken vault does not hide the error or stop the loop", async () => {
    const r = await ready();
    r.chain.snap.tradingKey = FACTORY;
    r.advance(31_000);
    await r.keeper.tick();
    assert.match(r.keeper.lastError!, /does not match/);
    assert.ok(r.db.vault(VAULT)!.lastError);
  });
});

describe("HTTP", () => {
  const up = async (r: Rig) => {
    const srv = r.api.server();
    await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
    after(() => {
      srv.closeAllConnections();
      srv.close();
    });
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
    const j = (v: unknown) =>
      JSON.stringify(v, (_, y: unknown) => (typeof y === "bigint" ? y.toString() : y));
    return {
      get: async (p: string) => {
        const q = await fetch(base + p);
        return { status: q.status, body: (await q.json()) as any };
      },
      post: async (
        p: string,
        b: unknown,
        h: Record<string, string> = { "content-type": "application/json" },
      ) => {
        const q = await fetch(base + p, {
          method: "POST",
          headers: h,
          body: typeof b === "string" ? b : j(b),
        });
        return { status: q.status, body: (await q.json()) as any };
      },
    };
  };
  it("full round trip and every read endpoint", async () => {
    const r = await ready(),
      h = await up(r),
      i = r.intent(),
      signature = await r.sign(i);
    const ok = await h.post(`/vaults/${VAULT}/intents`, { intent: i, signature });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.order.symbol, "BTC-PERP");
    const no = r.intent({ priceX18: x(2000) }),
      rej = await h.post(`/vaults/${VAULT}/intents`, { intent: no, signature: await r.sign(no) });
    assert.equal(rej.status, 422);
    assert.equal(rej.body.accepted, false);
    r.advance(20_000);
    await r.tick();
    for (const p of [
      "/health",
      "/status",
      "/config",
      "/markets",
      "/vaults",
      "/levels/events",
      `/vaults/${VAULT}`,
      ...["orders?status=all", "rejections", "positions", "equity", "risk", "epochs", "flows", "events"].map(
        (q) => `/vaults/${VAULT}/${q}`,
      ),
    ])
      assert.equal((await h.get(p)).status, 200, p);
    assert.equal((await h.get(`/vaults/${VAULT}/positions`)).body.positions[0].amountX18, x(10).toString());
    assert.equal((await h.get("/markets")).body.markets[0].status, "open");
    const st = (await h.get("/status")).body;
    assert.equal(st.vaults[0].setupStep, "done");
    assert.equal(st.owner, r.chain.ownerKey.address.toLowerCase());
    assert.equal(
      (await h.post(`/vaults/${VAULT}/preview`, { intent: r.intent({ amountX18: x(1) }) })).body.decision.ok,
      true,
    );
  });
  it("bad input gets a clean 4xx", async () => {
    const r = await ready(),
      h = await up(r);
    for (const [want, got] of [
      [404, h.get("/nope")],
      [400, h.get("/vaults/0x12")],
      [404, h.get(`/vaults/${FACTORY}`)],
      [400, h.get(`/vaults/${VAULT}/events?limit=0`)],
      [400, h.get(`/vaults/${VAULT}/events?before=1;drop`)],
      [400, h.post("/vault-approvals", "{")],
      [400, h.post("/vault-approvals", "{}", { "content-type": "text/plain" })],
      [400, h.post("/vault-approvals", { trader: 5 })],
      [413, h.post("/vault-approvals", { trader: "a".repeat(40_000) })],
      [400, h.post(`/vaults/${FACTORY}/intents`, { intent: r.intent(), signature: "0x00" })],
    ] as const) {
      const g = await got;
      assert.equal(g.status, want, JSON.stringify(g.body));
      assert.ok(g.body.error.code);
    }
  });
  it("rate limit", async () => {
    const r = await ready(),
      h = await up(r);
    const all = await Promise.all(Array.from({ length: 90 }, () => h.get("/config")));
    assert.ok(all.some((q) => q.status === 429));
  });
  it("no secret ever appears in a response", async () => {
    const r = await ready(),
      h = await up(r);
    const pk = r.cfg.masterSecret;
    for (const p of ["/status", "/config", `/vaults/${VAULT}`])
      assert.ok(!JSON.stringify((await h.get(p)).body).includes(pk.slice(0, 16)));
  });
});
