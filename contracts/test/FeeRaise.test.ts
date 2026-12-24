import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { encodeFunctionData, parseEventLogs } from "viem";
import { BTC, DAY, DEAD, HOUR, PRICE, reverts, setup, Status, U, X18, type Env } from "./helpers/fixture.js";

const ZERO = "0x0000000000000000000000000000000000000000";
const FAR = 2n ** 200n;
const COST = 100n * X18;
const NOTICE = BigInt(3 * DAY); // default
const LEVEL_PRICES = [0n, 1n, 1n, 1n, 1n, 1n];
let e: Env;
let token: any;
const as = (w: any) => ({ account: w.account });
const addr = (w: any) => w.account.address as `0x${string}`;
const near = (a: bigint, b: bigint, tolerance: bigint, what = "") =>
  assert.ok((a > b ? a - b : b - a) <= tolerance, `${what} ${a} != ${b} (±${tolerance})`);
const pnl = (sub: any, usd: bigint) => e.nado.write.addPnl([sub, usd * X18]);
const at = (t: bigint) => e.networkHelpers.time.increaseTo(t);
const nextAt = (t: bigint) => e.networkHelpers.time.setNextBlockTimestamp(t);

async function sell(t: any, price = COST) {
  await t.write.mint([addr(e.trader), 1_000_000n * X18]);
  await t.write.approve([e.levels.address, FAR], as(e.trader));
  await e.levels.write.setToken([t.address, LEVEL_PRICES]);
  await e.levels.write.setFeeRaisePrice([t.address, price]);
}
const schedule = (vault: any, bps: number, t = token.address, max = COST, w: any = e.trader) =>
  e.levels.write.scheduleFeeRaise([vault.address, bps, t, max], as(w));
const feeOf = async (vault: any) => {
  const [current, pending, effectiveAt] = (await e.levels.read.feeOf([vault.address])) as [number, number, bigint];
  assert.equal(((await vault.read.config()) as any).performanceFeeBps, current);
  return { current, pending, effectiveAt };
};
/** Settles with the settlement, and so the start of the next epoch, at exactly `t`. */
async function settleAt(vault: any, t: bigint) {
  await at(t - 3n);
  await e.nado.write.tick();
  await nextAt(t);
  await vault.write.settle(as(e.keeper));
  await e.nado.write.processAll();
}
/** Fee of a settlement, in USDT0 and as a share of `profit`. */
async function feeBps(vault: any, receipt: any, profit: bigint) {
  const [log] = parseEventLogs({ abi: vault.abi, logs: receipt.logs, eventName: "EpochSettled" }) as any;
  return Number(((BigInt(log.args.feeShares) * BigInt(log.args.sharePrice) * 10_000n) / 10n ** 36n + profit / 2n) / profit);
}
/** Runs settlements until the raise is in force. */
async function mature(vault: any) {
  await at((await feeOf(vault)).effectiveAt);
  for (let i = 0; i < 4 && (await feeOf(vault)).pending; i++) await e.settle(vault);
  assert.equal((await feeOf(vault)).pending, 0);
}

beforeEach(async () => {
  e = await setup();
  token = await e.viem.deployContract("MockToken", ["PLAT", 18]);
  await sell(token);
});

describe("announcing a raise", () => {
  it("caps the fee at 25% at creation and for raises", async () => {
    assert.equal(await e.factory.read.MAX_PERFORMANCE_FEE_BPS(), 2500);
    await reverts(e.createVault({ performanceFeeBps: 2501 }), "BadParams");
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await reverts(schedule(vault, 2501), "BadFee");
    await reverts(schedule(vault, 65535), "BadFee");
    await reverts(schedule(vault, 1000), "BadFee");
    await reverts(schedule(vault, 999), "BadFee");
    await schedule(vault, 2500);
  });

  it("splits the price like an upgrade, emits the announcement and shows it, but changes nothing yet", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    assert.deepEqual(await feeOf(vault), { current: 1000, pending: 0, effectiveAt: 0n });
    await e.levels.write.setBurnBps([7000]);
    const hash = await schedule(vault, 2000);
    const receipt = await e.client.waitForTransactionReceipt({ hash });
    const now = await e.now();
    const [log] = parseEventLogs({ abi: e.levels.abi, logs: receipt.logs, eventName: "FeeRaiseScheduled" }) as any;
    assert.equal(log.args.vault.toLowerCase(), vault.address.toLowerCase());
    assert.deepEqual(
      [log.args.currentFeeBps, log.args.newFeeBps, log.args.effectiveAt, log.args.paid, log.args.burned],
      [1000, 2000, now + NOTICE, COST, 70n * X18],
    );
    assert.deepEqual(await feeOf(vault), { current: 1000, pending: 2000, effectiveAt: now + NOTICE });
    assert.equal(await token.read.balanceOf([DEAD]), 70n * X18);
    assert.equal(await token.read.balanceOf([addr(e.treasury)]), 30n * X18);
    assert.equal(await token.read.balanceOf([e.levels.address]), 0n);
  });

  it("needs the trader, a real vault, an Active one, the expected token and price", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    for (const w of [e.owner, e.guardian, e.keeper, e.mallory])
      await reverts(schedule(vault, 2000, token.address, COST, w), "NotTrader");
    await reverts(schedule(token, 2000), "NotVault");
    await reverts(schedule(vault, 2000, e.usdt.address), "TokenChangedMeanwhile");
    await reverts(schedule(vault, 2000, token.address, COST - 1n), "PriceTooHigh");
    await e.levels.write.setFeeRaisePrice([token.address, 0n]);
    await reverts(schedule(vault, 2000), "BadPrice");
    await e.levels.write.setFeeRaisePrice([token.address, COST]);
    await vault.write.closeVault(as(e.trader));
    await reverts(schedule(vault, 2000), "VaultNotActive");
  });

  it("is refused during setup", async () => {
    const { vault } = await e.createVault({ performanceFeeBps: 1000 });
    await reverts(schedule(vault, 2000), "VaultNotActive");
  });

  it("is unavailable without a token; lowering still works", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await e.levels.write.setToken([ZERO, []]);
    await reverts(schedule(vault, 2000), "TokenNotSet");
    await reverts(schedule(vault, 2000, ZERO), "TokenNotSet");
    await reverts(e.levels.write.setFeeRaisePrice([token.address, 1n]), "TokenNotSet");
    await vault.write.lowerPerformanceFee([500], as(e.trader));
    assert.equal((await feeOf(vault)).current, 500);
  });

  it("a new token takes raises off sale until it is priced; repricing the same token does not", async () => {
    await e.levels.write.setToken([token.address, LEVEL_PRICES]);
    assert.equal(await e.levels.read.feeRaisePrice(), COST);
    const other = await e.viem.deployContract("MockToken", ["TWO", 6]);
    await e.levels.write.setToken([other.address, LEVEL_PRICES]);
    assert.equal(await e.levels.read.feeRaisePrice(), 0n);
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await reverts(schedule(vault, 2000, other.address), "BadPrice");
  });

  it("the notice is 3 days, adjustable from 1 to 7, and changing it does not touch a pending raise", async () => {
    assert.equal(await e.levels.read.feeRaiseDelay(), NOTICE);
    await reverts(e.levels.write.setFeeRaiseDelay([BigInt(DAY) - 1n]), "BadDelay");
    await reverts(e.levels.write.setFeeRaiseDelay([BigInt(7 * DAY) + 1n]), "BadDelay");
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await e.levels.write.setFeeRaiseDelay([BigInt(7 * DAY)]);
    await schedule(vault, 2000);
    const { effectiveAt } = await feeOf(vault);
    assert.equal(effectiveAt, (await e.now()) + BigInt(7 * DAY));
    await e.levels.write.setFeeRaiseDelay([BigInt(DAY)]);
    assert.equal((await feeOf(vault)).effectiveAt, effectiveAt);
    await at(effectiveAt - BigInt(DAY));
    for (let i = 0; i < 3; i++) await e.settle(vault);
    assert.equal((await feeOf(vault)).current, 1000);
  });

  it("paying again replaces the raise and restarts the notice", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await schedule(vault, 2000);
    const first = (await feeOf(vault)).effectiveAt;
    await at(first - 60n);
    await schedule(vault, 1500);
    const second = await feeOf(vault);
    assert.equal(second.pending, 1500);
    assert.equal(second.effectiveAt, (await e.now()) + NOTICE);
    assert.equal(await token.read.balanceOf([addr(e.trader)]), 1_000_000n * X18 - 2n * COST);
    await at(first + BigInt(HOUR));
    for (let i = 0; i < 3; i++) await e.settle(vault);
    assert.equal((await feeOf(vault)).current, 1000);
    await mature(vault);
    assert.equal((await feeOf(vault)).current, 1500);
  });

  it("replacing a raise that is due but still waiting restarts everything", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    const shares = await e.deposit(vault, e.alice, 1000n * U);
    await schedule(vault, 2000);
    const { effectiveAt } = await feeOf(vault);
    await vault.write.requestRedeem([shares], as(e.alice));
    await at(effectiveAt);
    await e.settle(vault);
    await schedule(vault, 2500); // alice still waits, the first raise had been due
    const again = (await feeOf(vault)).effectiveAt;
    for (let i = 0; i < 4; i++) await e.settle(vault);
    assert.equal((await feeOf(vault)).current, 1000);
    assert.equal((await feeOf(vault)).effectiveAt, again);
    await mature(vault);
    assert.equal((await feeOf(vault)).current, 2500);
  });

  it("the trader can cancel, nobody else, without a refund", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await reverts(e.levels.write.cancelFeeRaise([vault.address], as(e.trader)), "NoPendingRaise");
    await schedule(vault, 2000);
    for (const w of [e.owner, e.guardian, e.mallory])
      await reverts(e.levels.write.cancelFeeRaise([vault.address], as(w)), "NotTrader");
    const paid = await token.read.balanceOf([addr(e.trader)]);
    const hash = await e.levels.write.cancelFeeRaise([vault.address], as(e.trader));
    const receipt = await e.client.waitForTransactionReceipt({ hash });
    const [log] = parseEventLogs({ abi: e.levels.abi, logs: receipt.logs, eventName: "FeeRaiseCancelled" }) as any;
    assert.equal(log.args.newFeeBps, 2000);
    assert.equal(await token.read.balanceOf([addr(e.trader)]), paid);
    assert.deepEqual(await feeOf(vault), { current: 1000, pending: 0, effectiveAt: 0n });
    await e.networkHelpers.time.increase(4 * DAY);
    for (let i = 0; i < 3; i++) await e.settle(vault);
    assert.equal((await feeOf(vault)).current, 1000);
  });

  it("lowering is immediate and cancels a raise; raise and lower can alternate without a shortcut", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    for (let i = 0; i < 3; i++) {
      await schedule(vault, 2500);
      await at((await feeOf(vault)).effectiveAt); // even when it is due
      const lower = 900 - i * 100;
      const receipt = await e.client.waitForTransactionReceipt({ hash: await vault.write.lowerPerformanceFee([lower], as(e.trader)) });
      assert.equal(parseEventLogs({ abi: vault.abi, logs: receipt.logs, eventName: "PerformanceFeeLowered" }).length, 1);
      assert.equal(parseEventLogs({ abi: e.levels.abi, logs: receipt.logs, eventName: "FeeRaiseCancelled" }).length, 1);
      assert.deepEqual(await feeOf(vault), { current: lower, pending: 0, effectiveAt: 0n });
      await e.settle(vault);
      await e.settle(vault);
      assert.equal((await feeOf(vault)).current, lower);
    }
    // back to the old rate costs a full notice again
    await schedule(vault, 1000);
    assert.equal((await feeOf(vault)).effectiveAt, (await e.now()) + NOTICE);
  });

  it("a raise already paid for stands when the token is replaced or removed", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await schedule(vault, 2000);
    const pending = await feeOf(vault);
    await e.levels.write.setToken([(await e.viem.deployContract("MockToken", ["TWO", 6])).address, LEVEL_PRICES]);
    assert.deepEqual(await feeOf(vault), pending);
    await e.levels.write.setToken([ZERO, []]);
    await mature(vault);
    assert.equal((await feeOf(vault)).current, 2000);
  });
});

describe("tokens that misbehave", () => {
  it("fee on transfer, burnable and no-return tokens work, and leave nothing behind", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    for (const name of ["FeeToken", "BurnableToken", "NoReturnToken"]) {
      const t: any = await e.viem.deployContract(name as any);
      await sell(t);
      await schedule(vault, 2000, t.address);
      assert.equal((await feeOf(vault)).pending, 2000);
      assert.equal(await t.read.balanceOf([e.levels.address]), 0n);
      await e.levels.write.cancelFeeRaise([vault.address], as(e.trader));
    }
  });

  it("a trader who cannot pay announces nothing", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await token.write.setBlocked([addr(e.trader), true]);
    await reverts(schedule(vault, 2000), "blocked");
    assert.equal((await feeOf(vault)).pending, 0);
  });

  it("a callback cannot re-enter, even if the trader is the token itself", async () => {
    // so that nothing but the reentrancy guard stands in the way of the calls below
    await e.networkHelpers.impersonateAccount(token.address);
    await e.networkHelpers.setBalance(token.address, 10n ** 20n);
    const self = { account: token.address };
    await e.usdt.write.mint([token.address, 10_000n * U]);
    await e.usdt.write.approve([e.factory.address, FAR], self);
    await token.write.mint([token.address, 10_000n * X18]);
    await token.write.approve([e.levels.address, FAR], self);
    const { defaults, subaccountOf } = await import("./helpers/fixture.js");
    const args = await e.approval({ trader: token.address });
    const receipt = await e.client.waitForTransactionReceipt({ hash: await e.factory.write.createVault([{ ...defaults, performanceFeeBps: 1000 }, ...args], self) });
    const [log] = parseEventLogs({ abi: e.factory.abi, logs: receipt.logs, eventName: "VaultCreated" }) as any;
    const vault = await e.viem.getContractAt("TraderVault", log.args.vault);
    await e.nado.write.processAll();
    await e.nado.write.addOrderSigner([subaccountOf(vault.address), addr(e.tradingKey)], as(e.setupKey));
    await vault.write.finishSetup();
    await e.nado.write.processAll();
    await vault.write.activate();

    const announce = (bps: number) => e.levels.write.scheduleFeeRaise([vault.address, bps, token.address, COST], self);
    const encode = (abi: any, functionName: string, args: any[]) => encodeFunctionData({ abi, functionName, args } as any);
    for (const [target, data] of [
      [e.levels.address, encode(e.levels.abi, "scheduleFeeRaise", [vault.address, 2500, token.address, FAR])],
      [e.levels.address, encode(e.levels.abi, "cancelFeeRaise", [vault.address])],
      [e.levels.address, encode(e.levels.abi, "upgrade", [vault.address, token.address, FAR])],
      [vault.address, encode(vault.abi, "lowerPerformanceFee", [5])],
    ] as const) {
      await announce(2000);
      await e.client.call({ account: token.address, to: target, data }); // succeeds on its own
      await token.write.setHook([target, data]);
      await announce(2000);
      assert.ok((await token.read.hookCalls()) > 0n);
      assert.equal(await token.read.hookSucceeded(), false);
      assert.deepEqual([(await feeOf(vault)).current, (await feeOf(vault)).pending], [1000, 2000]);
      await token.write.setHook([ZERO, "0x"]);
    }
  });

  it("a callback that settles the vault during the payment does not get the new rate", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 1000 });
    await schedule(vault, 2000);
    await pnl(sub, 1000n);
    await at((await vault.read.epochTimes())[2]);
    await e.nado.write.tick();
    await token.write.setHook([vault.address, encodeFunctionData({ abi: vault.abi, functionName: "settle" })]);
    const { effectiveAt } = await feeOf(vault);
    await schedule(vault, 2500);
    assert.equal(await token.read.hookSucceeded(), true);
    const after = await feeOf(vault);
    assert.deepEqual([after.current, after.pending], [1000, 2500]);
    assert.ok(after.effectiveAt > effectiveAt);
  });
});

describe("when a raise applies", () => {
  it("profit up to the change is charged at the old rate, later profit at the new one, and never twice", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 1000 });
    await schedule(vault, 2500);
    const { effectiveAt } = await feeOf(vault);
    await pnl(sub, 1000n);
    await at(effectiveAt + 5n); // nobody settled all this time
    assert.equal(await feeBps(vault, await e.settle(vault), 1000n * U), 1000);
    assert.equal((await feeOf(vault)).current, 1000); // this epoch had closed before the effective time
    await pnl(sub, 400n);
    const receipt = await e.settle(vault);
    assert.equal(await feeBps(vault, receipt, 400n * U), 1000);
    const [raised] = parseEventLogs({ abi: vault.abi, logs: receipt.logs, eventName: "PerformanceFeeRaised" }) as any;
    assert.equal(raised.args.newFeeBps, 2500);
    assert.deepEqual(await feeOf(vault), { current: 2500, pending: 0, effectiveAt: 0n });
    assert.equal(await feeBps(vault, await e.settle(vault), 1n * U), 0);
    await pnl(sub, 1000n);
    assert.equal(await feeBps(vault, await e.settle(vault), 1000n * U), 2500);
  });

  it("boundary: an epoch whose cutoff is a second before the effective time does not apply it, an equal one does", async () => {
    for (const early of [1n, 0n]) {
      const { vault } = await e.activeVault(
        { performanceFeeBps: 1000 },
        { tradingKey: addr(e.wallets[12 + Number(early) * 2]), setupKey: addr(e.wallets[13 + Number(early) * 2]), setupWallet: e.wallets[13 + Number(early) * 2] },
      );
      await schedule(vault, 2000);
      const { effectiveAt } = await feeOf(vault);
      await settleAt(vault, effectiveAt - 900n - early);
      assert.equal((await vault.read.epochTimes())[0], effectiveAt - early);
      await e.settle(vault);
      assert.equal((await feeOf(vault)).current, early ? 1000 : 2000);
      if (early) await e.settle(vault);
      assert.equal((await feeOf(vault)).current, 2000);
    }
  });

  it("a settlement just before the effective time gives no head start", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 1000 });
    await schedule(vault, 2500);
    const { effectiveAt } = await feeOf(vault);
    await settleAt(vault, effectiveAt - 1n);
    assert.equal((await feeOf(vault)).current, 1000);
    await pnl(sub, 1000n);
    assert.equal(await feeBps(vault, await e.settle(vault), 1000n * U), 1000);
    assert.equal((await feeOf(vault)).current, 2500);
  });

  it("a loss at the change: the climb back is free, only profit above the old peak meets the new rate", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 1000 });
    await pnl(sub, 500n);
    await e.settle(vault);
    const peak = await vault.read.highWaterMark();
    await pnl(sub, -300n);
    await schedule(vault, 2500);
    await mature(vault);
    assert.equal(await vault.read.highWaterMark(), peak);
    const supply = await vault.read.totalSupply();
    await pnl(sub, 300n);
    await e.settle(vault);
    near(await vault.read.totalSupply(), supply, 10n ** 13n);
    await pnl(sub, 200n);
    assert.equal(await feeBps(vault, await e.settle(vault), 200n * U), 2500);
  });

  it("the trader settling in public gains nothing", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 0 });
    await schedule(vault, 2500);
    const { effectiveAt } = await feeOf(vault);
    await pnl(sub, 1000n);
    await at(effectiveAt);
    await e.nado.write.tick();
    await vault.write.settle(as(e.trader));
    await e.nado.write.processAll();
    await reverts(vault.write.settle(as(e.trader)), "NotReady");
    await at((await vault.read.epochTimes())[2]);
    await pnl(sub, 500n);
    await e.nado.write.tick();
    await vault.write.settle(as(e.trader));
    assert.equal(await vault.read.balanceOf([addr(e.treasury)]), 0n); // nothing charged at 0%
    assert.equal((await feeOf(vault)).current, 2500);
  });

  it("does not apply on Nado state from before the effective time", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await schedule(vault, 2500);
    const { effectiveAt } = await feeOf(vault);
    await settleAt(vault, effectiveAt - 900n);
    const [, end] = await vault.read.epochTimes();
    await at(end + 60n);
    await e.nado.write.setTime([effectiveAt - 1n]);
    await reverts(vault.write.settle(as(e.keeper)), "StalePrice");
    assert.equal((await feeOf(vault)).current, 1000);
  });

  it("dies when the vault starts closing", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 1000 });
    await e.deposit(vault, e.alice, 1000n * U);
    await schedule(vault, 2500);
    await at((await feeOf(vault)).effectiveAt);
    await vault.write.closeVault(as(e.trader));
    assert.deepEqual(await feeOf(vault), { current: 1000, pending: 0, effectiveAt: 0n });
    await pnl(sub, 1000n);
    assert.equal(await feeBps(vault, await e.settle(vault), 1000n * U), 1000);
    for (let i = 0; i < 3 && (await vault.read.status()) !== Status.Closed; i++) await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closed);
    assert.equal((await feeOf(vault)).current, 1000);
  });

  it("does not apply in the settlement in which a halted Nado closes the vault", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await schedule(vault, 2500);
    const { effectiveAt } = await feeOf(vault);
    await settleAt(vault, effectiveAt);
    await e.networkHelpers.time.increase(3 * DAY + 60);
    await vault.write.settle(as(e.keeper));
    assert.equal(await vault.read.status(), Status.Closing);
    assert.equal((await feeOf(vault)).current, 1000);
  });
});

describe("exits during the notice", () => {
  /** Alice asks to leave a second before the effective time, too late for the open epoch, and must wait
   * for the money while the vault goes on earning. Returns what she got. */
  async function slowExit(raise: boolean) {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 1000, minTraderShareBps: 0 });
    const shares = await e.deposit(vault, e.alice, 1000n * U);
    if (raise) await schedule(vault, 2500);
    else await e.levels.write.setBurnBps([5000]); // same number of blocks
    const effectiveAt = (await e.now()) + NOTICE;
    await settleAt(vault, effectiveAt - 1000n); // cutoff 100 s before the effective time
    const epoch = await vault.read.currentEpoch();
    await vault.write.requestDeposit([20n * U], as(e.bob)); // keeps the epoch from starting afresh
    await nextAt(effectiveAt - 1n);
    await vault.write.requestRedeem([shares], as(e.alice));
    assert.deepEqual(await vault.read.epochPending(), [20n * U, 0n], "alice is in the epoch after the open one");

    await pnl(sub, 100n);
    await e.settle(vault);
    assert.equal((await feeOf(vault)).current, 1000);
    await pnl(sub, 100n);
    await e.settle(vault, { process: false }); // epoch + 1: alice is due, the money is not here
    assert.equal(await vault.read.currentEpoch(), epoch + 2n);
    await e.nado.write.setFailNext([true]); // and Nado drops the withdrawal
    await e.nado.write.processAll();
    for (let i = 0; i < 6; i++) {
      assert.ok((await vault.read.pendingRedeem([addr(e.alice)])) > 0n);
      assert.equal((await feeOf(vault)).current, 1000, "waits for alice");
      if (i < 2) await pnl(sub, 100n);
      await e.settle(vault, { process: false });
      if (i < 1) await e.nado.write.setFailNext([true]);
      await e.nado.write.processAll();
      if ((await vault.read.pendingRedeem([addr(e.alice)])) === 0n) break;
    }
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n);
    assert.equal((await feeOf(vault)).current, raise ? 2500 : 1000, "applies in the settlement that pays her");
    const [, assets] = await vault.read.claimable([addr(e.alice)]);
    return assets as bigint;
  }

  it("an exit asked for one second before pays to the cent what it would without the raise", async () => {
    const snapshot = await e.networkHelpers.takeSnapshot();
    const without = await slowExit(false);
    await snapshot.restore();
    const withRaise = await slowExit(true);
    assert.ok(without > 1000n * U);
    assert.equal(withRaise, without);
  });

  it("requests made after the effective time cannot hold a raise up, however many there are", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await e.deposit(vault, e.alice, 1000n * U);
    await e.deposit(vault, e.mallory, 1000n * U);
    await schedule(vault, 2500);
    await vault.write.requestRedeem([500n * X18], as(e.alice));
    await at((await feeOf(vault)).effectiveAt);
    let settlements = 0;
    while ((await feeOf(vault)).pending) {
      assert.ok(settlements < 4, "blocked");
      await vault.write.requestRedeem([20n * X18], as(e.mallory)); // a new exit in every epoch
      await e.settle(vault);
      settlements++;
    }
    assert.ok((await vault.read.pendingRedeem([addr(e.mallory)])) > 0n, "the line was never empty");
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n);
  });

  it("an exit too small to be worth a withdrawal holds a raise up for about a day at most", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await e.deposit(vault, e.mallory, 1000n * U);
    await schedule(vault, 2500);
    const { effectiveAt } = await feeOf(vault);
    await settleAt(vault, effectiveAt - 900n);
    await vault.write.requestRedeem([5n * X18], as(e.mallory));
    await e.settle(vault);
    const [, , maturedAt] = await vault.read.oldestRedemption();
    assert.ok(maturedAt > 0n && (await feeOf(vault)).pending === 2500);
    await e.networkHelpers.time.increase(DAY);
    await e.settle(vault);
    await e.settle(vault);
    assert.equal((await feeOf(vault)).current, 2500);
  });

  it("a trader who keeps the margin busy only delays the raise", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 1000, maxLeverageX100: 500 });
    const shares = await e.deposit(vault, e.alice, 2000n * U);
    await schedule(vault, 2500);
    const { effectiveAt } = await feeOf(vault);
    await e.nado.write.trade([sub, BTC, (29n * X18) / 100n, 50_000n * X18]); // 14500 on ~3000
    await vault.write.requestRedeem([shares], as(e.alice));
    await at(effectiveAt);
    for (let i = 0; i < 5; i++) await e.settle(vault);
    assert.ok((await vault.read.pendingRedeem([addr(e.alice)])) > 0n);
    assert.equal((await feeOf(vault)).current, 1000);
    await e.nado.write.trade([sub, BTC, (-29n * X18) / 100n, 50_000n * X18]);
    for (let i = 0; i < 2; i++) await e.settle(vault);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n);
    assert.equal((await feeOf(vault)).current, 2500);
  });
});

describe("trust", () => {
  it("the owner has no way to change a vault's rate, hurry a raise or cancel it", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 1000 });
    await schedule(vault, 2000);
    const announced = await feeOf(vault);
    const o = as(e.owner);
    await reverts(vault.write.lowerPerformanceFee([0], o), "Unauthorized");
    await reverts(e.levels.write.scheduleFeeRaise([vault.address, 2500, token.address, FAR], o), "NotTrader");
    await reverts(e.levels.write.cancelFeeRaise([vault.address], o), "NotTrader");
    await reverts(e.levels.write.setFactory([e.factory.address], o), "AlreadySet");
    // the calls meant for vaults only reach the caller's own, empty, slot
    await e.levels.write.dropFeeRaise(o);
    await e.levels.write.takeFeeRaise([1n, 2n ** 255n, 2n ** 255n], o);
    await e.levels.write.setFeeRaiseDelay([BigInt(DAY)], o);
    await e.levels.write.setFeeRaisePrice([token.address, 1n], o);
    await e.levels.write.setToken([ZERO, []], o);
    assert.deepEqual(await feeOf(vault), announced);
    for (const w of [e.trader, e.mallory]) {
      await reverts(e.levels.write.setFeeRaiseDelay([BigInt(DAY)], as(w)), "NotOwner");
      await reverts(e.levels.write.setFeeRaisePrice([token.address, 1n], as(w)), "NotOwner");
    }
  });

  it("whatever LevelManager answers or fails to answer, settle and exits go on and the cap holds", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 1000 });
    const shares = await e.deposit(vault, e.alice, 1000n * U);
    const fake = await e.viem.deployContract("HostileLevels");
    await e.networkHelpers.setCode(e.levels.address, (await e.client.getCode({ address: fake.address }))!);
    const hostile = await e.viem.getContractAt("HostileLevels", e.levels.address);
    const rate = async () => ((await vault.read.config()) as any).performanceFeeBps;
    await vault.write.requestRedeem([shares], as(e.alice));
    for (const [mode, answer] of [[1n, 0n], [2n, 0n], [3n, 0n], [4n, 0n], [0n, 2501n], [0n, 10_000n], [0n, 2n ** 256n - 1n], [0n, 65536n + 2000n], [0n, 999n], [0n, 0n]] as const) {
      await hostile.write.set([mode, answer]);
      await pnl(sub, 10n);
      await e.settle(vault);
      assert.equal(await rate(), 1000, `mode ${mode}, answer ${answer}`);
    }
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n);
    await hostile.write.set([1n, 0n]);
    await vault.write.claim([addr(e.alice)]);
    await vault.write.closeVault(as(e.trader));
    for (let i = 0; i < 3 && (await vault.read.status()) !== Status.Closed; i++) await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closed);
  });
});
