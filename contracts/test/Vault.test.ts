import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { encodeFunctionData, parseEventLogs } from "viem";
import { BTC, DAY, ETH, HOUR, PRICE, reverts, setup, Status, subaccountOf, U, WETH, X18, type Env } from "./helpers/fixture.js";

let e: Env;
const as = (w: any) => ({ account: w.account });
const addr = (w: any) => w.account.address as `0x${string}`;
const near = (a: bigint, b: bigint, tolerance: bigint, what = "") =>
  assert.ok((a > b ? a - b : b - a) <= tolerance, `${what} ${a} != ${b} (±${tolerance})`);
const pnl = (sub: any, usd: bigint) => e.nado.write.addPnl([sub, usd * X18]);
const claimAll = async (vault: any, w: any) => {
  const before = await e.usdt.read.balanceOf([addr(w)]);
  await vault.write.claim([addr(w)]);
  return (await e.usdt.read.balanceOf([addr(w)])) - before;
};
const FAR = 2n ** 200n;

beforeEach(async () => { e = await setup(); });

describe("creation and setup", () => {
  it("runs Setup -> Active and prices the seed at exactly 1", async () => {
    const { vault, sub } = await e.createVault();
    assert.equal(await vault.read.status(), Status.Setup);
    assert.equal(await vault.read.subaccount(), sub);
    assert.equal(await vault.read.nadoInFlight(), true);
    await reverts(vault.write.activate(), "InFlight");
    await reverts(vault.write.finishSetup(), "InFlight");
    await e.nado.write.processAll();
    assert.equal((await e.nado.read.linkedSigner([sub])).toLowerCase(), addr(e.setupKey));
    await reverts(vault.write.finishSetup(), "NotReady"); // trading key not registered yet
    await reverts(vault.write.activate(), "NotReady");
    await e.nado.write.addOrderSigner([sub, addr(e.tradingKey)], as(e.setupKey));
    await reverts(vault.write.activate(), "NotReady"); // setup key still linked
    await vault.write.finishSetup();
    await reverts(vault.write.activate(), "InFlight");
    await e.nado.write.processAll();
    assert.equal(await e.nado.read.linkedSigner([sub]), "0x0000000000000000000000000000000000000000");
    await reverts(vault.write.finishSetup(as(e.mallory)), "NotReady"); // cannot be repeated to burn fees
    await vault.write.activate();
    assert.equal(await vault.read.status(), Status.Active);
    assert.equal(await vault.read.nav(), 1003n * U);
    assert.equal(await vault.read.sharePrice(), PRICE);
    assert.equal(await vault.read.highWaterMark(), PRICE);
    assert.equal(await vault.read.balanceOf([addr(e.trader)]), 1003n * X18);
    await reverts(vault.write.activate(), "WrongStatus");
    const c: any = await vault.read.config();
    assert.equal(c.name, "Alpha");
    assert.equal(await vault.read.name(), "Alpha");
    assert.deepEqual(await vault.read.allowedProducts(), [BTC, ETH]);
  });

  it("takes no outside money before activation", async () => {
    const { vault } = await e.createVault();
    await reverts(vault.write.requestDeposit([100n * U], as(e.alice)), "WrongStatus");
    await reverts(vault.write.requestRedeem([1n], as(e.trader)), "WrongStatus");
    await reverts(vault.write.settle(as(e.keeper)), "WrongStatus");
  });

  it("lets the trader leave an unfinished setup with the seed", async () => {
    const { vault } = await e.createVault();
    await reverts(vault.write.closeVault(as(e.mallory)), "Unauthorized");
    await vault.write.closeVault(as(e.trader));
    await e.nado.write.processAll();
    const shares = await vault.read.balanceOf([addr(e.trader)]);
    await vault.write.requestRedeem([shares], as(e.trader));
    await e.settle(vault);
    await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closed);
    near(await claimAll(vault, e.trader), 1002n * U, U);
  });

  it("requires the relay's approval, bound to trader, keys and time", async () => {
    const { defaults } = await import("./helpers/fixture.js");
    const create = (args: any, w = e.trader) => e.factory.write.createVault([defaults, ...args] as any, as(w));
    await reverts(create(await e.approval({ signer: e.mallory })), "BadSignature");
    await reverts(create(await e.approval(), e.alice), "BadSignature");
    await reverts(create(await e.approval({ deadline: 1n })), "Expired");
    const ok = await e.approval();
    await reverts(create([ok[1], ok[0], ok[2], ok[3]]), "BadSignature");
    await create(ok);
    await reverts(create(ok), "BadKey"); // keys are never shared between vaults
    await reverts(create(await e.approval({ tradingKey: addr(e.setupKey), setupKey: addr(e.bob) })), "BadKey");
  });

  it("validates parameters", async () => {
    const bad = (o: any, name: string) => reverts(e.createVault(o), name);
    await bad({ performanceFeeBps: 2501 }, "BadParams");
    await bad({ maxDrawdownBps: 2999 }, "BadParams");
    await bad({ maxDrawdownBps: 7501 }, "BadParams");
    await bad({ minTraderShareBps: 10001 }, "BadParams");
    await bad({ maxLeverageX100: 99 }, "BadParams");
    await bad({ maxLeverageX100: 5001 }, "BadParams");
    await bad({ name: "" }, "BadParams");
    await bad({ allowedProducts: [] }, "BadProducts");
    await bad({ allowedProducts: [ETH, BTC] }, "BadProducts");
    await bad({ allowedProducts: [BTC, BTC] }, "BadProducts");
    await bad({ allowedProducts: [0, BTC] }, "BadProducts");
    await bad({ allowedProducts: [BTC, 999] }, "BadProducts");
    await bad({ allowedProducts: [BTC, WETH] }, "BadProducts"); // spot, and not ascending
    await bad({ allowedProducts: [WETH] }, "BadProducts"); // spot
    await bad({ allowedProducts: Array.from({ length: 129 }, (_, i) => i + 1) }, "BadProducts");
    await bad({ allMarkets: true }, "BadProducts"); // a list next to "all"
    await bad({ seedAssets: 99n * U }, "SeedTooSmall");
    await bad({ seedAssets: 20_001n * U }, "SeedAboveCap");
    await e.factory.write.setCreationPaused([true]);
    await bad({}, "CreationPaused");
  });

  it("cannot be initialized again, nor can the implementation", async () => {
    const { vault } = await e.activeVault();
    const { defaults } = await import("./helpers/fixture.js");
    const args = [defaults, addr(e.mallory), addr(e.mallory), addr(e.mallory)] as any;
    await reverts(vault.write.initialize(args, as(e.mallory)), "Unauthorized");
    const impl = await e.viem.getContractAt("TraderVault", await e.factory.read.implementation());
    await reverts(impl.write.initialize(args, as(e.mallory)), "Unauthorized");
  });

  it("pages through vaults", async () => {
    const { vault } = await e.createVault();
    assert.equal(await e.factory.read.vaultCount(), 1n);
    assert.deepEqual((await e.factory.read.vaults([0n, 10n])).map((a: string) => a.toLowerCase()), [vault.address.toLowerCase()]);
    assert.deepEqual(await e.factory.read.vaults([1n, 10n]), []);
    assert.equal(await e.factory.read.isVault([vault.address]), true);
    assert.equal(await e.factory.read.isVault([addr(e.alice)]), false);
  });
});

describe("deposits, redemptions and price", () => {
  it("full lifecycle with profit: deposit, trade, redeem, close", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 0 });
    assert.equal(await e.deposit(vault, e.alice, 1003n * U), 1003n * X18);
    await pnl(sub, 200n);
    near(await vault.read.sharePrice(), (PRICE * 2206n) / 2006n, 10n ** 16n);
    await vault.write.requestRedeem([1003n * X18], as(e.alice));
    await e.settle(vault);
    assert.ok((await vault.read.pendingRedeem([addr(e.alice)])) > 0n);
    await e.settle(vault);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n);
    near(await claimAll(vault, e.alice), 1103n * U, 2n * U); // minus the $1 withdrawal fee
    await vault.write.closeVault(as(e.trader));
    await e.settle(vault);
    await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closed);
    const shares = await vault.read.balanceOf([addr(e.trader)]);
    await vault.write.requestRedeem([shares], as(e.trader)); // instant once closed
    near(await claimAll(vault, e.trader), 1102n * U, 3n * U);
    assert.equal(await vault.read.totalSupply(), 0n);
  });

  it("waiting deposits and claimable money are not part of NAV", async () => {
    const { vault } = await e.activeVault();
    const before = await vault.read.nav();
    await vault.write.requestDeposit([500n * U], as(e.alice));
    assert.equal(await vault.read.nav(), before);
    assert.deepEqual(await vault.read.totalPending(), [500n * U, 0n]);
    assert.equal(await vault.read.pendingDeposit([addr(e.alice)]), 500n * U);
    await e.settle(vault, { process: false });
    // the deposit is in Nado's queue now, and still counted
    assert.equal(await vault.read.nadoInFlight(), true);
    assert.equal(await vault.read.nav(), before + 500n * U);
    await e.nado.write.processAll();
    assert.equal(await vault.read.nav(), before + 500n * U);
    assert.deepEqual(await vault.read.claimable([addr(e.alice)]), [500n * X18, 0n]);
  });

  it("first-depositor inflation: a donor cannot round others down to nothing", async () => {
    const { vault } = await e.activeVault({ seedAssets: 100n * U });
    // the trader leaves almost nothing behind, then donates
    await vault.write.requestRedeem([(await vault.read.balanceOf([addr(e.trader)])) - 1n], as(e.trader));
    await e.settle(vault);
    await e.settle(vault);
    await claimAll(vault, e.trader);
    await e.usdt.write.transfer([vault.address, 10_000n * U], as(e.trader));
    const shares = await e.deposit(vault, e.alice, 1000n * U);
    const nav = await vault.read.nav();
    const worth = (shares * (nav + 1n)) / ((await vault.read.totalSupply()) + 10n ** 12n);
    near(worth, 1000n * U, 10n * U, "alice's stake");
  });

  it("rounds against the user in both directions", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 0 });
    await e.nado.write.addPnl([sub, 123456789012345678n * 7n]);
    const price0 = await vault.read.sharePrice();
    const shares = await e.deposit(vault, e.alice, 33_333_333n);
    assert.ok((shares * price0) / 10n ** 36n <= 33_333_333n);
    const price1 = await vault.read.sharePrice();
    assert.ok(price1 >= price0);
    await vault.write.requestRedeem([shares], as(e.alice));
    await e.settle(vault);
    await e.settle(vault);
    assert.ok((await claimAll(vault, e.alice)) <= 33_333_333n);
    // everyone else is no worse than the withdrawal fee they are reimbursed for
    assert.ok((await vault.read.sharePrice()) >= price1 - 10n ** 18n);
  });

  it("nets deposits against redemptions at one price in the same epoch", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 0 });
    await e.deposit(vault, e.alice, 1000n * U);
    await pnl(sub, 400n);
    await vault.write.requestDeposit([600n * U], as(e.bob));
    await vault.write.requestRedeem([500n * X18], as(e.alice));
    const price = await vault.read.sharePrice();
    const receipt = await e.settle(vault);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n); // paid at once by bob's money
    const paid = await claimAll(vault, e.alice);
    near(paid, (500n * X18 * price) / 10n ** 36n, 2n);
    await vault.write.claim([addr(e.bob)]);
    near(((await vault.read.balanceOf([addr(e.bob)])) * price) / 10n ** 36n, 600n * U, 2n);
    near(await vault.read.sharePrice(), price, 10n ** 16n);
    assert.ok(receipt.gasUsed > 0n);
  });

  it("requests can be cancelled before the cutoff, not after, and again if the epoch is a day overdue", async () => {
    const { vault } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await vault.write.requestDeposit([50n * U], as(e.alice));
    await vault.write.requestRedeem([100n * X18], as(e.alice));
    await vault.write.cancelDeposit(as(e.alice));
    await vault.write.cancelRedeem(as(e.alice));
    assert.equal(await vault.read.balanceOf([addr(e.alice)]), 1000n * X18);
    assert.deepEqual(await vault.read.totalPending(), [0n, 0n]);
    await reverts(vault.write.cancelDeposit(as(e.alice)), "NothingPending");
    await reverts(vault.write.cancelRedeem(as(e.alice)), "NothingPending");

    await vault.write.requestDeposit([50n * U], as(e.alice));
    await vault.write.requestRedeem([100n * X18], as(e.alice));
    const [cutoff, end] = await vault.read.epochTimes();
    await e.networkHelpers.time.increaseTo(cutoff);
    await reverts(vault.write.cancelDeposit(as(e.alice)), "RequestLocked");
    await reverts(vault.write.cancelRedeem(as(e.alice)), "RequestLocked");
    await e.networkHelpers.time.increaseTo(end + BigInt(DAY));
    await vault.write.cancelDeposit(as(e.alice));
    await vault.write.cancelRedeem(as(e.alice));
  });

  it("a settled redemption can no longer be cancelled", async () => {
    const { vault } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await vault.write.requestRedeem([500n * X18], as(e.alice));
    await e.settle(vault);
    await reverts(vault.write.cancelRedeem(as(e.alice)), "NothingPending");
  });

  it("a locked request cannot be added to; one made after the cutoff can", async () => {
    const { vault } = await e.activeVault();
    await vault.write.requestDeposit([50n * U], as(e.alice));
    const [cutoff] = await vault.read.epochTimes();
    await e.networkHelpers.time.increaseTo(cutoff);
    await reverts(vault.write.requestDeposit([25n * U], as(e.alice)), "RequestLocked");
    await vault.write.requestDeposit([70n * U], as(e.bob));
    await vault.write.requestDeposit([10n * U], as(e.bob));
    assert.deepEqual(await vault.read.epochPending(), [50n * U, 0n]); // bob's is not final
    await e.settle(vault);
    assert.deepEqual(await vault.read.claimable([addr(e.alice)]), [50n * X18, 0n]);
    assert.equal(await vault.read.pendingDeposit([addr(e.bob)]), 80n * U);
    await vault.write.requestDeposit([25n * U], as(e.alice)); // possible again
    await e.settle(vault);
    assert.deepEqual(await vault.read.claimable([addr(e.bob)]), [80n * X18, 0n]);
  });

  it("transfers of shares are free and carry the claim to value", async () => {
    const { vault } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await vault.write.transfer([addr(e.bob), 400n * X18], as(e.alice));
    await vault.write.requestRedeem([400n * X18], as(e.bob));
    await e.settle(vault); await e.settle(vault);
    near(await claimAll(vault, e.bob), 400n * U, 2n * U);
  });

  it("math holds far above 1M", async () => {
    await e.levels.write.addLevel(["0x0000000000000000000000000000000000000000", 10n ** 15n, 0n]); // $1B
    const { vault, sub } = await e.activeVault();
    const token = await e.viem.deployContract("MockToken", ["PLAT", 18]);
    await token.write.mint([addr(e.trader), 100n]);
    await token.write.approve([e.levels.address, 100n], as(e.trader));
    await e.levels.write.setToken([token.address, [0n, 1n, 1n, 1n, 1n, 1n, 1n]]);
    for (let i = 0; i < 6; i++) await e.levels.write.upgrade([vault.address, token.address, 1n], as(e.trader));
    await e.usdt.write.mint([addr(e.alice), 10n ** 15n]);
    const shares = await e.deposit(vault, e.alice, 900_000_000n * U);
    assert.equal(shares, 900_000_000n * X18);
    await pnl(sub, 100_000_000n);
    await e.settle(vault); // fee is charged
    await vault.write.requestRedeem([shares], as(e.alice));
    await e.settle(vault); await e.settle(vault); await e.settle(vault);
    const [, assets] = await vault.read.claimable([addr(e.alice)]);
    const profit = (100_000_000n * U * 900_000_000n) / 900_001_003n;
    near(assets, 900_000_000n * U + (profit * 80n) / 100n, 100n * U);
  });
});

describe("settlement timing", () => {
  it("only a keeper settles at the end of the epoch, anybody after the timeout, nobody before", async () => {
    const { vault } = await e.activeVault();
    await vault.write.requestDeposit([50n * U], as(e.alice));
    const [, end, publicFrom] = await vault.read.epochTimes();
    await reverts(vault.write.settle(as(e.keeper)), "NotReady");
    await e.networkHelpers.time.increaseTo(end);
    await e.nado.write.tick();
    await reverts(vault.write.settle(as(e.mallory)), "NotReady");
    await reverts(vault.write.settle(as(e.owner)), "NotReady");
    await e.networkHelpers.time.increaseTo(publicFrom);
    await vault.write.settle(as(e.mallory));
    assert.deepEqual(await vault.read.claimable([addr(e.alice)]), [50n * X18, 0n]);
  });

  it("refuses to settle while our entry is in Nado's queue, however long others' are", async () => {
    const { vault } = await e.activeVault();
    await vault.write.requestDeposit([50n * U], as(e.alice));
    await e.settle(vault, { process: false });
    const [, end] = await vault.read.epochTimes();
    await e.networkHelpers.time.increaseTo(end);
    await e.nado.write.tick();
    await reverts(vault.write.settle(as(e.keeper)), "InFlight");
    // a stranger's later deposit to the vault's subaccount does not count as ours
    await e.usdt.write.approve([e.nado.address, FAR], as(e.mallory));
    await e.nado.write.process([1n]);
    await e.nado.write.depositCollateralWithReferral([subaccountOf(vault.address), 0, 5n * U, ""], as(e.mallory));
    assert.equal(await vault.read.nadoInFlight(), false);
    await vault.write.settle(as(e.keeper));
  });

  it("sandwich: a request made with the price already known never gets that price", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 0 });
    await e.deposit(vault, e.alice, 1000n * U);
    await vault.write.requestDeposit([20n * U], as(e.bob));
    const [, end] = await vault.read.epochTimes();
    await e.networkHelpers.time.increaseTo(end);
    await pnl(sub, 1000n); // big profit, visible on chain
    // mallory jumps in front of settle
    await vault.write.requestDeposit([1000n * U], as(e.mallory));
    await vault.write.settle(as(e.keeper));
    await e.nado.write.processAll();
    assert.deepEqual(await vault.read.claimable([addr(e.mallory)]), [0n, 0n]);
    await e.settle(vault);
    await vault.write.claim([addr(e.mallory)]);
    const shares = await vault.read.balanceOf([addr(e.mallory)]);
    assert.ok((shares * (await vault.read.sharePrice())) / 10n ** 36n <= 1000n * U);
  });

  it("will not price requests from Nado state older than the end of the epoch", async () => {
    const { vault } = await e.activeVault();
    await vault.write.requestDeposit([50n * U], as(e.alice));
    const [, end] = await vault.read.epochTimes();
    await e.networkHelpers.time.increaseTo(end);
    await e.nado.write.setTime([end - 1n]);
    await reverts(vault.write.settle(as(e.keeper)), "StalePrice");
    await e.nado.write.setTime([end]);
    await vault.write.settle(as(e.keeper));
  });

  it("an idle vault starts a fresh epoch for the first request, and that cannot delay others", async () => {
    const { vault } = await e.activeVault();
    await e.networkHelpers.time.increase(5 * DAY);
    await vault.write.requestDeposit([50n * U], as(e.alice));
    const [cutoff, end] = await vault.read.epochTimes();
    near(end, (await e.now()) + BigInt(HOUR / 2), 2n);
    await e.networkHelpers.time.increaseTo(cutoff);
    await vault.write.requestDeposit([50n * U], as(e.mallory));
    assert.equal((await vault.read.epochTimes())[1], end);
    await e.settle(vault);
    assert.deepEqual(await vault.read.claimable([addr(e.alice)]), [50n * X18, 0n]);
  });

  it("if Nado stops for three days the vault closes, refunds deposits and still pays", async () => {
    const { vault } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await vault.write.requestDeposit([50n * U], as(e.bob));
    await e.networkHelpers.time.increase(2 * DAY);
    await reverts(vault.write.settle(as(e.keeper)), "StalePrice");
    await e.networkHelpers.time.increase(DAY);
    await vault.write.settle(as(e.mallory));
    assert.equal(await vault.read.status(), Status.Closing);
    assert.equal(await claimAll(vault, e.bob), 50n * U);
    // nobody runs the sequencer: the queue is executed publicly after three days
    await e.networkHelpers.time.increase(3 * DAY);
    while (await vault.read.nadoInFlight()) await e.nado.write.executeSlowModeTransaction(as(e.mallory));
    await vault.write.settle(as(e.mallory));
    near(await claimAll(vault, e.alice), 1000n * U, 2n * U);
  });
});

describe("withdrawals that fail, lag or repeat", () => {
  let vault: any, sub: any;
  beforeEach(async () => {
    ({ vault, sub } = await e.activeVault({ performanceFeeBps: 0 }));
    await e.deposit(vault, e.alice, 1000n * U);
    await e.deposit(vault, e.bob, 1000n * U);
  });

  it("silently failed withdrawal is retried and paid exactly once", async () => {
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault, { process: false });
    await reverts(vault.write.retryWithdrawal(as(e.keeper)), "InFlight");
    await e.nado.write.setFailNext([true]);
    await e.nado.write.processAll();
    assert.equal(await vault.read.nadoInFlight(), false);
    assert.ok((await vault.read.pendingRedeem([addr(e.alice)])) > 990n * X18);
    await reverts(vault.write.retryWithdrawal(as(e.mallory)), "NotReady"); // rate limit: each try costs $1
    await reverts(vault.write.retryWithdrawal(as(e.keeper)), "NotReady"); // keepers included
    await e.networkHelpers.time.increase(HOUR);
    await e.nado.write.tick();
    await vault.write.retryWithdrawal(as(e.keeper));
    await e.nado.write.processAll();
    await e.networkHelpers.time.increase(HOUR);
    await e.nado.write.tick();
    await reverts(vault.write.retryWithdrawal(as(e.keeper)), "NothingToWithdraw"); // money is here
    await e.settle(vault);
    const paid = await claimAll(vault, e.alice);
    near(paid, 1000n * U, 3n * U);
    assert.equal(await claimAll(vault, e.alice), 0n);
    await e.settle(vault);
    assert.equal(await claimAll(vault, e.alice), 0n);
    near(await vault.read.nav(), 2003n * U, 3n * U);
  });

  it("anybody can retry after an hour", async () => {
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault, { process: false });
    await e.nado.write.setFailNext([true]);
    await e.nado.write.processAll();
    await e.networkHelpers.time.increase(HOUR);
    await e.nado.write.tick();
    await vault.write.retryWithdrawal(as(e.mallory));
    assert.equal(await vault.read.nadoInFlight(), true);
  });

  it("a withdrawal stuck in the queue for days is paid once when it lands", async () => {
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault, { process: false });
    await e.networkHelpers.time.increase(3 * DAY);
    await e.nado.write.tick();
    await reverts(vault.write.settle(as(e.mallory)), "InFlight");
    await e.nado.write.executeSlowModeTransaction(as(e.mallory));
    await e.settle(vault);
    near(await claimAll(vault, e.alice), 1000n * U, 2n * U);
  });

  it("if Nado debits the account but the transfer is lost, nobody is paid from others' reserved money", async () => {
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.nado.write.setDropPayouts([true]);
    await e.settle(vault);
    await e.nado.write.setDropPayouts([false]);
    near(await vault.read.nav(), 1996n * U, 30n * U); // the loss is visible in NAV and shared
    await vault.write.requestDeposit([100n * U], as(e.carol));
    await e.settle(vault);
    assert.ok((await e.usdt.read.balanceOf([vault.address])) >= (await vault.read.reservedAssets()));
  });

  it("locked margin: pays what it can now and the rest at the later price", async () => {
    // 3000 of equity carrying 12000 of BTC, at the vault's 5x limit after 600 leaves
    await e.nado.write.trade([sub, BTC, (24n * X18) / 100n, 50_000n * X18]);
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault);
    await e.settle(vault);
    const first = await claimAll(vault, e.alice);
    near(first, 600n * U, 10n * U);
    const left = await vault.read.pendingRedeem([addr(e.alice)]);
    near(left, 400n * X18, 10n * X18);
    // position closed at a 10% loss
    await e.nado.write.setPrice([BTC, 45_000n * X18]);
    const price = await vault.read.sharePrice();
    assert.ok(price < PRICE);
    await e.nado.write.trade([sub, BTC, -(24n * X18) / 100n, 45_000n * X18]);
    await e.settle(vault);
    await e.settle(vault);
    near(await claimAll(vault, e.alice), (BigInt(left) * price) / 10n ** 36n, 3n * U);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n);
  });

  it("after three days a redemption may use all free margin", async () => {
    await e.nado.write.trade([sub, BTC, (28n * X18) / 100n, 50_000n * X18]); // 14000 on ~3000
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    for (let i = 0; i < 3; i++) await e.settle(vault);
    const stuck = await vault.read.pendingRedeem([addr(e.alice)]);
    assert.ok(stuck > 700n * X18);
    await e.networkHelpers.time.increase(3 * DAY);
    await e.settle(vault);
    await e.settle(vault);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n);
  });

  it("pays first come, first served across epochs", async () => {
    await e.nado.write.trade([sub, BTC, (24n * X18) / 100n, 50_000n * X18]);
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault);
    await vault.write.requestRedeem([1000n * X18], as(e.bob));
    await e.settle(vault);
    await e.settle(vault);
    assert.ok((await vault.read.claimable([addr(e.alice)]))[1] > 500n * U);
    assert.equal((await vault.read.claimable([addr(e.bob)]))[1], 0n);
    const [, unpaid, maturedAt] = await vault.read.oldestRedemption();
    assert.equal(unpaid, await vault.read.pendingRedeem([addr(e.alice)]));
    assert.ok(maturedAt > 0n);
    await e.nado.write.trade([sub, BTC, -(24n * X18) / 100n, 50_000n * X18]);
    await e.settle(vault); await e.settle(vault);
    near(await claimAll(vault, e.alice), 1000n * U, 5n * U);
    near(await claimAll(vault, e.bob), 1000n * U, 5n * U);
  });

  it("one account can hold requests in several unpaid epochs", async () => {
    await e.nado.write.trade([sub, BTC, (28n * X18) / 100n, 50_000n * X18]);
    let asked = 0n;
    for (const part of [500n, 300n, 200n]) {
      await vault.write.requestRedeem([part * X18], as(e.alice));
      asked += part * X18;
      await e.settle(vault);
      await vault.write.claim([addr(e.alice)]);
    }
    assert.ok((await vault.read.pendingRedeem([addr(e.alice)])) > 700n * X18);
    await e.nado.write.trade([sub, BTC, -(28n * X18) / 100n, 50_000n * X18]);
    await e.settle(vault); await e.settle(vault);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n);
    await vault.write.claim([addr(e.alice)]);
    near((await e.usdt.read.balanceOf([addr(e.alice)])) - 9_999_000n * U, 1000n * U, 6n * U);
    assert.equal(asked, 1000n * X18);
  });

  it("tiny exits do not make the vault pay a withdrawal fee every epoch", async () => {
    // spend the vault's own cash first
    await vault.write.requestRedeem([3n * X18], as(e.bob));
    await e.settle(vault);
    await vault.write.requestRedeem([4n * X18], as(e.alice));
    const r1 = await e.settle(vault);
    assert.equal(await vault.read.nadoInFlight(), false);
    assert.ok((await vault.read.pendingRedeem([addr(e.alice)])) > 0n);
    assert.ok(r1.gasUsed > 0n);
    await e.networkHelpers.time.increase(DAY);
    await e.settle(vault); await e.settle(vault);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n); // but they are paid within a day or so
  });

  it("a batch paid in parts is charged each withdrawal fee once", async () => {
    await e.nado.write.trade([sub, BTC, (24n * X18) / 100n, 50_000n * X18]);
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault); // pays 3 from cash, asks Nado: fee 1
    await e.settle(vault); // part paid, asks again if margin allows
    await e.nado.write.trade([sub, BTC, -(24n * X18) / 100n, 50_000n * X18]);
    for (let i = 0; i < 3; i++) await e.settle(vault);
    const paid = await e.client.getContractEvents({ address: vault.address, abi: e.redemptionQueue.abi, eventName: "RedemptionPaid", fromBlock: 0n });
    const asked = await e.client.getContractEvents({ address: vault.address, abi: vault.abi, eventName: "WithdrawalSubmitted", fromBlock: 0n });
    assert.ok(paid.length >= 3 && asked.length >= 2, `${paid.length} ${asked.length}`);
    assert.equal(paid.reduce((sum: bigint, l: any) => sum + l.args.fees, 0n), BigInt(asked.length) * U);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n);
  });

  it("after the cash for fees is gone, whoever retries can pay the fee", async () => {
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault, { process: false });
    for (let i = 0; i < 16; i++) { // every attempt fails and costs $1
      await e.nado.write.setFailNext([true]);
      await e.nado.write.processAll();
      await e.networkHelpers.time.increase(HOUR);
      await e.nado.write.tick();
      await vault.write.retryWithdrawal(as(e.keeper)).catch(() => {});
      if ((await e.usdt.read.balanceOf([vault.address])) - (await vault.read.reservedAssets()) < U) break;
    }
    await e.nado.write.setFailNext([true]);
    await e.nado.write.processAll();
    assert.ok((await e.usdt.read.balanceOf([vault.address])) - (await vault.read.reservedAssets()) < U);
    await e.networkHelpers.time.increase(HOUR);
    await e.nado.write.tick();
    const before = await e.usdt.read.balanceOf([addr(e.alice)]);
    await vault.write.retryWithdrawal(as(e.alice));
    assert.equal(before - (await e.usdt.read.balanceOf([addr(e.alice)])), U);
    await e.nado.write.processAll();
    await e.settle(vault);
    assert.ok((await claimAll(vault, e.alice)) > 985n * U); // she pays for the 12 attempts
  });

  it("the redeemer, not the others, bears the withdrawal fee", async () => {
    const before = await vault.read.sharePrice();
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault); await e.settle(vault);
    assert.ok((await vault.read.sharePrice()) >= before - PRICE / 100_000n);
  });
});

describe("losses", () => {
  it("negative equity: nobody is paid at zero while positions are open, cash stays the vault's", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 0 });
    await e.deposit(vault, e.alice, 1000n * U);
    await e.nado.write.trade([sub, BTC, X18 / 10n, 50_000n * X18]);
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.nado.write.setPrice([BTC, 20_000n * X18]); // -3000 on 2003
    assert.equal(await vault.read.nav(), 12n * U); // only the fee reserve; Nado debt is not ours to pay
    await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closing); // drawdown stop
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 1000n * X18);
    // the price recovers before liquidation: the waiting shares recover with it
    await e.nado.write.setPrice([BTC, 45_000n * X18]);
    await e.nado.write.trade([sub, BTC, -X18 / 10n, 45_000n * X18]);
    await e.settle(vault); await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closed);
    assert.ok((await claimAll(vault, e.alice)) > 700n * U);
  });

  it("a moment of near-zero equity with open positions does not spend the cash for fees", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 0, maxDrawdownBps: 7500 });
    await e.deposit(vault, e.alice, 1000n * U);
    await e.nado.write.trade([sub, BTC, X18 / 10n, 50_000n * X18]);
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    const onNado = (await vault.read.nav()) - 12n * U;
    await e.nado.write.setPrice([BTC, 50_000n * X18 - ((onNado - U) * 10n ** 13n)]); // $1 left on Nado
    await e.settle(vault);
    assert.ok((await e.usdt.read.balanceOf([vault.address])) - (await vault.read.reservedAssets()) >= 9n * U);
  });

  it("wiped out flat: closes, redemptions finish, waiting deposits come back whole", async () => {
    const { vault, sub } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await vault.write.requestRedeem([400n * X18], as(e.alice));
    await vault.write.requestDeposit([300n * U], as(e.bob));
    await pnl(sub, -5000n);
    await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closed);
    assert.equal(await claimAll(vault, e.bob), 300n * U);
    await vault.write.requestRedeem([600n * X18], as(e.alice));
    assert.ok((await claimAll(vault, e.alice)) <= 12n * U); // her part of the fee reserve
    await reverts(vault.write.requestDeposit([300n * U], as(e.bob)), "WrongStatus");
  });

  it("drawdown stop triggers at the limit and not before", async () => {
    const { vault, sub } = await e.activeVault({ maxDrawdownBps: 3000 });
    await pnl(sub, -290n);
    await reverts(vault.write.triggerDrawdownStop(as(e.mallory)), "NotTriggered");
    await pnl(sub, -11n);
    await vault.write.triggerDrawdownStop(as(e.mallory));
    assert.equal(await vault.read.status(), Status.Closing);
    await reverts(vault.write.triggerDrawdownStop(), "WrongStatus");
  });

  it("drawdown is measured from the settled peak, and settle enforces it too", async () => {
    const { vault, sub } = await e.activeVault({ maxDrawdownBps: 3000, performanceFeeBps: 0 });
    await pnl(sub, 1003n);
    await e.settle(vault);
    near(await vault.read.highWaterMark(), 2n * PRICE, 10n ** 19n);
    await vault.write.requestDeposit([100n * U], as(e.alice));
    await pnl(sub, -650n); // -32%, still above the starting price
    await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closing);
    assert.equal(await claimAll(vault, e.alice), 100n * U);
  });

  it("price triggers need fresh Nado state", async () => {
    const { vault, sub } = await e.activeVault({ maxDrawdownBps: 3000 });
    await pnl(sub, -500n);
    await e.networkHelpers.time.increase(HOUR + 60);
    await reverts(vault.write.triggerDrawdownStop(), "StalePrice");
  });
});

describe("performance fee", () => {
  const feeValue = async (vault: any, w: any) =>
    (BigInt(await vault.read.balanceOf([addr(w)])) * (await vault.read.sharePrice())) / 10n ** 36n;

  it("takes the agreed part of profit, split with the platform", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 2000 });
    await e.deposit(vault, e.alice, 1003n * U);
    const traderBefore = await vault.read.balanceOf([addr(e.trader)]);
    await pnl(sub, 1000n);
    await e.settle(vault);
    // 20% of 1000 = 200, of which 10% to the platform
    near(await feeValue(vault, e.treasury), 20n * U, 10n);
    const price = await vault.read.sharePrice();
    near((((await vault.read.balanceOf([addr(e.trader)])) - traderBefore) * price) / 10n ** 36n, 180n * U, 10n);
    near(await feeValue(vault, e.alice), 1003n * U + 400n * U, 10n);
    near(await vault.read.highWaterMark(), price, 10n);
  });

  it("is never charged on principal", async () => {
    const { vault } = await e.activeVault();
    const supply = await vault.read.totalSupply();
    await e.deposit(vault, e.alice, 5000n * U);
    for (let i = 0; i < 3; i++) await e.settle(vault);
    assert.equal(await vault.read.totalSupply(), supply + 5000n * X18);
    assert.equal(await vault.read.balanceOf([addr(e.treasury)]), 0n);
    await vault.write.requestRedeem([5000n * X18], as(e.alice));
    await e.settle(vault); await e.settle(vault);
    near(await vault.read.totalSupply(), supply, 10n ** 13n);
    assert.equal(await vault.read.balanceOf([addr(e.treasury)]), 0n);
  });

  it("charges nothing while recovering a loss, then only the part above the old peak", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 2500 });
    await pnl(sub, -300n);
    await e.settle(vault);
    const supply = await vault.read.totalSupply();
    await pnl(sub, 250n);
    await e.settle(vault);
    assert.equal(await vault.read.totalSupply(), supply);
    assert.equal(await vault.read.highWaterMark(), PRICE);
    await pnl(sub, 150n); // 100 above the start
    await e.settle(vault);
    const minted = (await vault.read.totalSupply()) - supply;
    near((minted * (await vault.read.sharePrice())) / 10n ** 36n, 25n * U, 10n);
    const after = await vault.read.totalSupply();
    await e.settle(vault);
    assert.equal(await vault.read.totalSupply(), after); // not twice
  });

  it("someone who enters below the peak pays nothing for the climb back", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 2500 });
    await pnl(sub, -400n);
    const shares = await e.deposit(vault, e.alice, 603n * U);
    await pnl(sub, 800n);
    await e.settle(vault);
    near((shares * (await vault.read.sharePrice())) / 10n ** 36n, 1003n * U, U);
    assert.equal(await vault.read.balanceOf([addr(e.treasury)]), 0n);
  });

  it("the vault itself only lets it be lowered, and only by the trader", async () => {
    const { vault } = await e.activeVault();
    await reverts(vault.write.lowerPerformanceFee([2000], as(e.trader)), "CannotLoosen");
    await reverts(vault.write.lowerPerformanceFee([2500], as(e.trader)), "CannotLoosen");
    await reverts(vault.write.lowerPerformanceFee([100], as(e.owner)), "Unauthorized");
    await vault.write.lowerPerformanceFee([100], as(e.trader));
    assert.equal(((await vault.read.config()) as any).performanceFeeBps, 100);
  });
});

describe("caps, access and the trader's own share", () => {
  it("enforces the cap of the vault's level on NAV plus waiting deposits", async () => {
    const { vault } = await e.activeVault();
    await vault.write.requestDeposit([10_000n * U], as(e.alice));
    assert.deepEqual(await vault.read.capacity(), [20_000n * U, 8_997n * U]);
    await reverts(vault.write.requestDeposit([8_997n * U + 1n], as(e.bob)), "CapExceeded");
    await vault.write.requestDeposit([8_997n * U], as(e.bob));
    assert.deepEqual(await vault.read.capacity(), [20_000n * U, 0n]);
    await reverts(vault.write.requestDeposit([10n * U], as(e.trader)), "CapExceeded");
  });

  it("each level opens exactly its cap", async () => {
    const { vault } = await e.activeVault();
    const token = await e.viem.deployContract("MockToken", ["PLAT", 18]);
    await token.write.mint([addr(e.trader), 100n]);
    await token.write.approve([e.levels.address, 100n], as(e.trader));
    await e.levels.write.setToken([token.address, [0n, 1n, 1n, 1n, 1n, 1n]]);
    for (const cap of [20_000n, 50_000n, 100_000n, 250_000n, 500_000n, 1_000_000n]) {
      const [c, remaining] = await vault.read.capacity();
      assert.equal(c, cap * U);
      await reverts(vault.write.requestDeposit([remaining + 1n], as(e.alice)), "CapExceeded");
      await vault.write.requestDeposit([remaining], as(e.alice));
      if (cap < 1_000_000n) await e.levels.write.upgrade([vault.address, token.address, 1n], as(e.trader));
    }
  });

  it("profit may exceed the cap; it only blocks new money", async () => {
    const { vault, sub } = await e.activeVault();
    await pnl(sub, 30_000n);
    await reverts(vault.write.requestDeposit([10n * U], as(e.alice)), "CapExceeded");
    await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Active);
  });

  it("private vaults take listed accounts only", async () => {
    const { vault } = await e.activeVault({ isPrivate: true });
    await reverts(vault.write.requestDeposit([50n * U], as(e.alice)), "NotAllowed");
    await reverts(vault.write.setAllowed([[addr(e.alice)], true], as(e.alice)), "Unauthorized");
    await vault.write.setAllowed([[addr(e.alice)], true], as(e.trader));
    assert.equal(await vault.read.isAllowed([addr(e.alice)]), true);
    await e.deposit(vault, e.alice, 50n * U);
    await vault.write.setAllowed([[addr(e.alice)], false], as(e.trader));
    await vault.write.requestRedeem([50n * X18], as(e.alice)); // leaving needs no permission
    await vault.write.requestDeposit([50n * U], as(e.trader));
  });

  it("keeps the trader's minimum share against redemption, transfer and dilution", async () => {
    const { vault } = await e.activeVault({ minTraderShareBps: 1000 });
    assert.deepEqual(await vault.read.capacity(), [20_000n * U, 9_027n * U]);
    await reverts(vault.write.requestDeposit([9_028n * U], as(e.alice)), "TraderShareTooLow");
    await e.deposit(vault, e.alice, 4000n * U);
    // 5003 total: the trader must keep 500.3
    await reverts(vault.write.requestRedeem([510n * X18], as(e.trader)), "TraderShareTooLow");
    await reverts(vault.write.transfer([addr(e.bob), 510n * X18], as(e.trader)), "TraderShareTooLow");
    await vault.write.approve([addr(e.bob), FAR], as(e.trader));
    await reverts(vault.write.transferFrom([addr(e.trader), addr(e.bob), 510n * X18], as(e.bob)), "TraderShareTooLow");
    await vault.write.setAutoExit([PRICE * 2n, 0n], as(e.trader));
    await e.nado.write.tick();
    await reverts(vault.write.triggerAutoExit([addr(e.trader)]), "TraderShareTooLow");
    await vault.write.requestRedeem([500n * X18], as(e.trader));
    await reverts(vault.write.requestRedeem([10n * X18], as(e.trader)), "TraderShareTooLow");
    await vault.write.closeVault(as(e.trader));
    await vault.write.requestRedeem([503n * X18], as(e.trader)); // free once closing
  });

  it("both trader and guardian can pause deposits, and neither can undo the other", async () => {
    const { vault } = await e.activeVault();
    await vault.write.setDepositsPaused([true], as(e.guardian));
    await vault.write.setDepositsPaused([false], as(e.trader));
    await reverts(vault.write.requestDeposit([50n * U], as(e.alice)), "DepositsPaused");
    assert.equal(((await vault.read.config()) as any).depositsPaused, true);
    assert.equal((await vault.read.capacity())[1], 0n);
    await vault.write.setDepositsPaused([true], as(e.trader));
    await vault.write.setDepositsPaused([false], as(e.guardian));
    await reverts(vault.write.requestDeposit([50n * U], as(e.alice)), "DepositsPaused");
    await vault.write.setDepositsPaused([false], as(e.trader));
    await vault.write.requestDeposit([50n * U], as(e.alice));
    await reverts(vault.write.setDepositsPaused([true], as(e.owner)), "Unauthorized");
  });

  it("risk can only be tightened", async () => {
    const { vault } = await e.activeVault();
    await reverts(vault.write.tightenRisk([501, false, [BTC]], as(e.trader)), "CannotLoosen");
    await reverts(vault.write.tightenRisk([0, false, [BTC]], as(e.trader)), "CannotLoosen");
    await reverts(vault.write.tightenRisk([500, false, [BTC, 6]], as(e.trader)), "CannotLoosen");
    await reverts(vault.write.tightenRisk([500, false, [BTC, BTC]], as(e.trader)), "CannotLoosen");
    await reverts(vault.write.tightenRisk([500, false, [BTC]], as(e.alice)), "Unauthorized");
    await vault.write.tightenRisk([300, false, [ETH]], as(e.trader));
    assert.deepEqual(await vault.read.allowedProducts(), [ETH]);
    await reverts(vault.write.tightenRisk([300, false, [BTC, ETH]], as(e.trader)), "CannotLoosen");
    await reverts(vault.write.tightenRisk([400, false, [ETH]], as(e.trader)), "CannotLoosen");
  });
});

describe("markets", () => {
  const all = { allMarkets: true, allowedProducts: [] as number[] };
  /** Perp market with a 5% haircut. */
  const list = (id: number, price: bigint) => e.nado.write.addMarket([id, "0x0000000000000000000000000000000000000000", true, price, 95n * 10n ** 16n, 105n * 10n ** 16n]);

  it("a vault for all markets has those listed later too, and says so explicitly", async () => {
    const { vault } = await e.activeVault(all);
    assert.equal((await vault.read.config()).allMarkets, true);
    assert.deepEqual(await vault.read.allowedProducts(), [BTC, ETH]);
    await list(900, 7n * X18);
    assert.deepEqual(await vault.read.allowedProducts(), [BTC, ETH, 900]);
  });

  it("all can become a list, a list never becomes all, not through an empty list either", async () => {
    const { vault } = await e.activeVault(all);
    const tighten = (...a: any[]) => vault.write.tightenRisk(a as any, as(e.trader));
    await tighten(400, true, []);
    let c = await vault.read.config();
    assert.deepEqual([c.allMarkets, c.maxLeverageX100], [true, 400]);
    await reverts(tighten(401, true, []), "CannotLoosen");
    await reverts(tighten(400, true, [BTC]), "CannotLoosen");
    for (const bad of [[ETH, BTC], [BTC, BTC], [0], [WETH], [BTC, 900]]) await reverts(tighten(400, false, bad), "BadProducts");
    await tighten(300, false, [BTC, ETH]);
    await list(900, 7n * X18);
    c = await vault.read.config();
    assert.deepEqual([c.allMarkets, c.maxLeverageX100], [false, 300]);
    assert.deepEqual(await vault.read.allowedProducts(), [BTC, ETH]);
    await reverts(tighten(300, true, []), "CannotLoosen");
    await reverts(tighten(300, false, [BTC, ETH, 900]), "CannotLoosen");
    await tighten(300, false, []); // nothing at all, for good
    assert.deepEqual(await vault.read.allowedProducts(), []);
    assert.equal((await vault.read.config()).allMarkets, false);
    await reverts(tighten(300, true, []), "CannotLoosen");
    await reverts(tighten(300, false, [BTC]), "CannotLoosen");
  });

  it("all can become no market at all", async () => {
    const { vault } = await e.activeVault(all);
    await vault.write.tightenRisk([500, false, []], as(e.trader));
    assert.equal((await vault.read.config()).allMarkets, false);
    assert.deepEqual(await vault.read.allowedProducts(), []);
  });

  for (const [what, o] of [["all markets", all], ["a list without them", {}], ["no market left", { tighten: true }]] as const)
    it(`exits leave the rest within the leverage limit, wherever the positions are: ${what}`, async () => {
      const { tighten, ...params } = o as any;
      const { vault, sub } = await e.activeVault(params);
      await e.deposit(vault, e.alice, 1997n * U); // 3000 in total, at most 5x
      if (tighten) await vault.write.tightenRisk([500, false, []], as(e.trader));
      for (let i = 0; i < 40; i++) await list(900 + i, 10n * X18);
      // 12,000 of exposure: 30 small ones, long and short, in markets listed after the vault was made, and spot
      for (let i = 0; i < 30; i++) await e.nado.write.trade([sub, 905 + i, (i % 2 ? 1n : -1n) * 30n * X18, 10n * X18]);
      await e.nado.write.trade([sub, WETH, X18, 2_000n * X18]);
      await e.nado.write.trade([sub, ETH, -X18 / 2n, 2_000n * X18]);
      await vault.write.requestRedeem([1000n * X18], as(e.alice));
      const r = await e.settle(vault);
      const [log] = parseEventLogs({ abi: vault.abi, logs: r.logs, eventName: "WithdrawalSubmitted" }) as any;
      const onNado = (await vault.read.nav()) + (await vault.read.reservedAssets()) + log.args.assets - (await e.usdt.read.balanceOf([vault.address]));
      near(log.args.assets, onNado - 2400n * U, 5n); // 12,000 / 5
      assert.ok(log.args.assets < 620n * U);
    });

  it("more than 100 positions: the rest is overestimated as well", async () => {
    const { vault, sub } = await e.activeVault(all);
    await e.deposit(vault, e.alice, 1997n * U);
    for (let i = 0; i < 110; i++) await list(900 + i, 10n * X18);
    for (let i = 0; i < 110; i++) await e.nado.write.trade([sub, 900 + i, X18, 10n * X18]); // 1,100, 1,000 of it found
    await vault.write.requestRedeem([1997n * X18], as(e.alice));
    await vault.write.tightenRisk([100, true, []], as(e.trader));
    const r = await e.settle(vault);
    const [log] = parseEventLogs({ abi: vault.abi, logs: r.logs, eventName: "WithdrawalSubmitted" }) as any;
    const onNado = (await vault.read.nav()) + (await vault.read.reservedAssets()) + log.args.assets - (await e.usdt.read.balanceOf([vault.address]));
    near(log.args.assets, onNado - 1500n * U, 5n); // 5 of haircut left, taken as 500
  });

  it("past 256 markets exposure is overestimated, never missed, and three days end the wait", async () => {
    const { vault, sub } = await e.activeVault(all);
    await e.deposit(vault, e.alice, 1997n * U);
    for (let i = 0; i < 260; i++) await list(900 + i, 10n * X18);
    await e.nado.write.trade([sub, 1150, 50n * X18, 10n * X18]); // 500, found: about the 253rd
    await e.nado.write.trade([sub, 1159, 10n * X18, 10n * X18]); // 100, not found: 5 of haircut count as 500
    await vault.write.requestRedeem([1997n * X18], as(e.alice));
    await vault.write.tightenRisk([100, true, []], as(e.trader)); // 1x: 1000 of margin stays, and not 600
    const r = await e.settle(vault);
    const [log] = parseEventLogs({ abi: vault.abi, logs: r.logs, eventName: "WithdrawalSubmitted" }) as any;
    const onNado = (await vault.read.nav()) + (await vault.read.reservedAssets()) + log.args.assets - (await e.usdt.read.balanceOf([vault.address]));
    near(log.args.assets, onNado - 1000n * U, 5n);
    await e.networkHelpers.time.increase(3 * DAY);
    await e.settle(vault);
    await e.settle(vault);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n);
  });
});

describe("leaving", () => {
  it("works while deposits are paused and while closing", async () => {
    const { vault } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await e.deposit(vault, e.bob, 1000n * U);
    await vault.write.setDepositsPaused([true], as(e.guardian));
    await vault.write.setDepositsPaused([true], as(e.trader));
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault); await e.settle(vault);
    near(await claimAll(vault, e.alice), 1000n * U, 2n * U);
    await vault.write.closeVault(as(e.trader));
    await vault.write.requestRedeem([1000n * X18], as(e.bob));
    await e.settle(vault); await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closed);
    near(await claimAll(vault, e.bob), 1000n * U, 3n * U);
  });

  it("requests made after the last cutoff are paid when the vault closes", async () => {
    const { vault } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await e.deposit(vault, e.bob, 1000n * U);
    await vault.write.closeVault(as(e.trader));
    await e.settle(vault);
    await vault.write.requestRedeem([500n * X18], as(e.bob));
    const [cutoff] = await vault.read.epochTimes();
    await e.networkHelpers.time.increaseTo(cutoff);
    await vault.write.requestRedeem([1000n * X18], as(e.alice)); // next epoch
    await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closed);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 0n);
    near(await claimAll(vault, e.alice), 1000n * U, 2n * U);
    near(await claimAll(vault, e.bob), 500n * U, 2n * U);
  });

  it("Closing does not strip margin from open positions beyond what is owed", async () => {
    const { vault, sub } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await e.nado.write.trade([sub, BTC, X18 / 100n, 50_000n * X18]);
    await vault.write.closeVault(as(e.trader));
    await e.settle(vault);
    assert.equal(await vault.read.nadoInFlight(), false);
    assert.equal(await vault.read.status(), Status.Closing);
    near(await vault.read.nav(), 2003n * U, U);
    await e.nado.write.trade([sub, BTC, -X18 / 100n, 50_000n * X18]);
    await e.settle(vault); await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closed);
  });

  it("money arriving on Nado after closing can be brought home by anyone", async () => {
    const { vault, sub } = await e.activeVault();
    await vault.write.closeVault(as(e.trader));
    await e.settle(vault); await e.settle(vault);
    assert.equal(await vault.read.status(), Status.Closed);
    const before = await vault.read.nav();
    await pnl(sub, 100n);
    assert.equal(await vault.read.nav(), before);
    await e.networkHelpers.time.increase(HOUR);
    await e.nado.write.tick();
    await vault.write.retryWithdrawal(as(e.mallory));
    await e.nado.write.processAll();
    assert.equal(await vault.read.nav(), before + 99n * U);
  });

  it("a blacklisted account only blocks itself", async () => {
    const { vault } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await e.deposit(vault, e.bob, 1000n * U);
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await vault.write.requestRedeem([1000n * X18], as(e.bob));
    await e.usdt.write.setBlocked([addr(e.alice), true]);
    await e.settle(vault); await e.settle(vault);
    await reverts(vault.write.claim([addr(e.alice)]), "blocked");
    near(await claimAll(vault, e.bob), 1000n * U, 2n * U);
  });
});

describe("auto-exit", () => {
  it("stop-loss and take-profit fire on price, once, for the whole balance, called by anyone", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 0 });
    await e.deposit(vault, e.alice, 1003n * U);
    await reverts(vault.write.setAutoExit([PRICE, PRICE], as(e.alice)), "BadAutoExit");
    await vault.write.setAutoExit([(PRICE * 9n) / 10n, (PRICE * 12n) / 10n], as(e.alice));
    await e.nado.write.tick();
    await reverts(vault.write.triggerAutoExit([addr(e.alice)], as(e.mallory)), "NotTriggered");
    await pnl(sub, -210n);
    await vault.write.triggerAutoExit([addr(e.alice)], as(e.mallory));
    assert.equal(await vault.read.balanceOf([addr(e.alice)]), 0n);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 1003n * X18);
    await reverts(vault.write.triggerAutoExit([addr(e.alice)], as(e.mallory)), "NotTriggered");
    await vault.write.cancelRedeem(as(e.alice)); // only a request: the owner can still take it back

    await vault.write.setAutoExit([0n, (PRICE * 12n) / 10n], as(e.alice));
    await pnl(sub, 700n);
    await vault.write.triggerAutoExit([addr(e.alice)], as(e.mallory));
    await e.settle(vault); await e.settle(vault);
    assert.ok((await claimAll(vault, e.alice)) > 1200n * U); // paid to alice, not to the caller
  });

  it("includes shares not claimed yet", async () => {
    const { vault } = await e.activeVault();
    await vault.write.requestDeposit([100n * U], as(e.alice));
    await e.settle(vault);
    await vault.write.setAutoExit([PRICE * 2n, 0n], as(e.alice));
    await vault.write.triggerAutoExit([addr(e.alice)]);
    assert.equal(await vault.read.pendingRedeem([addr(e.alice)]), 100n * X18);
  });

  it("does nothing for accounts that never set it", async () => {
    const { vault } = await e.activeVault();
    await reverts(vault.write.triggerAutoExit([addr(e.trader)], as(e.mallory)), "NotTriggered");
  });
});

describe("isolated accounts, stray money and tokens", () => {
  it("equity moved to an isolated subaccount stays in NAV", async () => {
    const { vault, sub } = await e.activeVault();
    const before = await vault.read.nav();
    const iso = (vault.address.toLowerCase() + "000000000000000200697 36f".replace(" ", "")).slice(0, 66) as `0x${string}`;
    await e.nado.write.moveToIsolated([sub, iso, 500n * X18]);
    assert.equal(await vault.read.nav(), before);
    await vault.write.requestDeposit([100n * U], as(e.alice));
    await e.settle(vault);
    assert.deepEqual(await vault.read.claimable([addr(e.alice)]), [100n * X18, 0n]);
  });

  it("nav() equals the emitting getHealth path used by settle, with positions on both engines", async () => {
    const { vault, sub } = await e.activeVault();
    await e.nado.write.trade([sub, BTC, -X18 / 50n, 50_000n * X18]);
    await e.nado.write.trade([sub, WETH, X18 / 10n, 2_000n * X18]);
    await e.nado.write.setPrice([BTC, 50_123n * X18]);
    await e.nado.write.setPrice([WETH, 1_987n * X18]);
    const nav = await vault.read.nav();
    const receipt = await e.settle(vault);
    const { parseEventLogs } = await import("viem");
    const [log]: any = parseEventLogs({ abi: vault.abi, logs: receipt.logs, eventName: "EpochSettled" });
    assert.equal(log.args.nav, nav);
  });

  it("operators can recover another subaccount and stray tokens, only into the vault", async () => {
    const { vault, sub } = await e.activeVault();
    const other = (vault.address.toLowerCase() + "6f7468657200000000000000") as `0x${string}`;
    const name = "0x6f7468657200000000000000" as `0x${string}`;
    await pnl(sub, -200n); await e.nado.write.addPnl([other, 200n * X18]);
    await reverts(vault.write.recoverSubaccount([name, 200n * U], as(e.mallory)), "Unauthorized");
    await reverts(vault.write.recoverSubaccount([name, 201n * U], as(e.keeper)), "NothingToWithdraw");
    await reverts(vault.write.recoverSubaccount(["0x64656661756c740000000000", 200n * U], as(e.keeper)), "NotAllowed");
    await vault.write.recoverSubaccount([name, 200n * U], as(e.keeper));
    await e.nado.write.processAll();
    assert.equal(await vault.read.nav(), 1002n * U);

    await e.weth.write.mint([vault.address, X18]);
    await reverts(vault.write.redepositToken([WETH], as(e.mallory)), "Unauthorized");
    await reverts(vault.write.redepositToken([WETH], as(e.keeper)), "NotReady"); // one intervention a day
    await e.networkHelpers.time.increase(DAY);
    await reverts(vault.write.redepositToken([0], as(e.keeper)), "bad token");
    await vault.write.redepositToken([WETH], as(e.keeper));
    await e.nado.write.processAll();
    assert.equal(await vault.read.nav(), 3002n * U);
  });

  it("donations only make shareholders richer", async () => {
    const { vault } = await e.activeVault({ performanceFeeBps: 0 });
    await e.deposit(vault, e.alice, 1003n * U);
    await e.usdt.write.transfer([vault.address, 200n * U], as(e.mallory));
    near(await vault.read.sharePrice(), (PRICE * 2206n) / 2006n, 10n ** 16n);
    await e.settle(vault);
    near(await vault.read.nav(), 2206n * U, 1n);
  });
});

describe("emergency path", () => {
  const signer = "0x00000000000000000000000000000000000E1111" as const;
  it("opens only for the guardian and only when a redemption is seven days overdue", async () => {
    const { vault, sub } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await reverts(vault.write.linkEmergencySigner([signer], as(e.guardian)), "NotOverdue");
    await e.nado.write.trade([sub, BTC, X18 / 10n * 3n / 2n, 50_000n * X18]); // margin fully used
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault);
    await e.networkHelpers.time.increase(6 * DAY);
    await reverts(vault.write.linkEmergencySigner([signer], as(e.guardian)), "NotOverdue");
    await e.networkHelpers.time.increase(DAY);
    for (const w of [e.owner, e.keeper, e.trader, e.mallory])
      await reverts(vault.write.linkEmergencySigner([signer], as(w)), "Unauthorized");
    await vault.write.linkEmergencySigner([signer], as(e.guardian)); // no extra delay
    assert.equal(await vault.read.status(), Status.Closing);
    await e.nado.write.processAll();
    assert.equal(await e.nado.read.linkedSigner([sub]), signer);
    await reverts(vault.write.removeEmergencySigner(as(e.guardian)), "NotReady"); // one intervention a day
    await e.networkHelpers.time.increase(DAY);
    await vault.write.removeEmergencySigner(as(e.guardian));
    await e.nado.write.processAll();
    assert.equal(await e.nado.read.linkedSigner([sub]), "0x0000000000000000000000000000000000000000");
  });

  it("a redemption that was paid does not keep the door open", async () => {
    const { vault } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await vault.write.requestRedeem([500n * X18], as(e.alice));
    await e.settle(vault); await e.settle(vault);
    await e.networkHelpers.time.increase(30 * DAY);
    await reverts(vault.write.linkEmergencySigner([signer], as(e.guardian)), "NotOverdue");
  });

  it("whatever the emergency signer withdraws lands in the vault and pays the queue", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 0 });
    await e.deposit(vault, e.alice, 1000n * U);
    await e.nado.write.trade([sub, BTC, X18 / 10n * 3n / 2n, 50_000n * X18]);
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault);
    await e.networkHelpers.time.increase(7 * DAY);
    await vault.write.linkEmergencySigner([addr(e.carol)], as(e.guardian));
    await e.nado.write.processAll();
    await e.nado.write.trade([sub, BTC, -X18 / 10n * 3n / 2n, 50_000n * X18]);
    const own = await e.usdt.read.balanceOf([addr(e.carol)]);
    await e.nado.write.linkedWithdraw([sub, 1500n * U], as(e.carol));
    assert.equal(await e.usdt.read.balanceOf([addr(e.carol)]), own);
    await e.settle(vault);
    near(await claimAll(vault, e.alice), 1000n * U, 5n * U);
  });
});

describe("limits on every role, outside the emergency path", () => {
  it("while no redemption is seven days overdue, a hostile owner with every role cannot stop an exit, exceed the fee ceiling or take funds", async () => {
    const { vault, sub } = await e.activeVault({ performanceFeeBps: 2000 });
    await e.deposit(vault, e.alice, 1003n * U);
    const o = e.owner;
    await e.admin.write.transferEverything([addr(o)]);
    await e.admin.write.setKeeper([addr(e.keeper), false]); // no honest keeper left
    await e.admin.write.setTreasury([vault.address]); // try to break fee minting
    await e.factory.write.setCreationPaused([true]);
    await reverts(e.factory.write.setPlatformFeeBps([2001]), "BadParams");
    await e.factory.write.setPlatformFeeBps([2000]);
    await vault.write.setDepositsPaused([true], as(o));
    await reverts(vault.write.linkEmergencySigner([addr(o)], as(o)), "NotOverdue");
    await reverts(vault.write.closeVault(as(o)), "Unauthorized");
    for (const amount of [1n, FAR]) await reverts(vault.write.transferFrom([addr(e.alice), addr(o), amount], as(o)));

    await pnl(sub, 1000n);
    await vault.write.requestRedeem([1003n * X18], as(e.alice));
    for (let i = 0; i < 2; i++) {
      const [, , publicFrom] = await vault.read.epochTimes();
      await e.networkHelpers.time.increaseTo(publicFrom);
      await e.nado.write.tick();
      await vault.write.settle(as(e.alice)); // alice settles for herself
      await e.nado.write.processAll();
    }
    // the full 20% trader fee is the most that can be taken from profit, whoever shares it
    near(await claimAll(vault, e.alice), 1403n * U, 3n * U);
  });

  it("a hostile guardian or keeper cannot keep Nado's queue busy to stop settle", async () => {
    const name = "0x6f7468657200000000000000" as `0x${string}`;
    const { vault, sub } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await e.nado.write.addPnl([(vault.address.toLowerCase() + name.slice(2)) as `0x${string}`, 200n * X18]); // a donation
    await e.weth.write.mint([vault.address, X18]);
    const signer = addr(e.mallory);
    const attacks: Record<string, () => Promise<unknown>> = {
      remove: () => vault.write.removeEmergencySigner(as(e.guardian)),
      recover: () => vault.write.recoverSubaccount([name, 10n * U], as(e.keeper)),
      redeposit: async () => { await e.weth.write.mint([vault.address, X18 / 100n]); return vault.write.redepositToken([WETH], as(e.keeper)); },
      retry: () => vault.write.retryWithdrawal(as(e.keeper)),
      link: () => vault.write.linkEmergencySigner([signer], as(e.guardian)),
    };
    const landed: Record<string, number> = {};
    // Overdue redemption, so that every one of these calls is open to them.
    await e.nado.write.trade([sub, BTC, X18 / 10n * 3n / 2n, 50_000n * X18]);
    await vault.write.requestRedeem([1000n * X18], as(e.alice));
    await e.settle(vault);
    await e.networkHelpers.time.increase(7 * DAY);
    // One day, one attempt of everything every ten minutes, each entry taking ten minutes to leave the queue.
    let free = 0;
    for (let i = 0; i < 24 * 6; i++) {
      await e.nado.write.processAll();
      await e.nado.write.tick();
      for (const [k, attack] of Object.entries(attacks))
        await attack().then(() => { landed[k] = (landed[k] ?? 0) + 1; }, () => {});
      if (!(await vault.read.nadoInFlight())) free++;
      await e.networkHelpers.time.increase(600);
    }
    const operator = (landed.remove ?? 0) + (landed.recover ?? 0) + (landed.redeposit ?? 0) + (landed.link ?? 0);
    assert.ok(operator <= 2, `${operator} operator transactions in a day`);
    assert.ok((landed.retry ?? 0) <= 24, "retries are limited for keepers too");
    assert.ok(free >= 24 * 6 - 25, `settle was possible in only ${free} of 144 slots`);
  });

  it("the vault exposes no function that sends assets to an address of the caller's choice", async () => {
    const { vault } = await e.activeVault();
    const writes = vault.abi
      .filter((x: any) => x.type === "function" && !["view", "pure"].includes(x.stateMutability))
      .map((x: any) => x.name).sort();
    assert.deepEqual(writes, [
      "activate", "approve", "cancelDeposit", "cancelRedeem", "claim", "closeVault", "finishSetup", "initialize",
      "linkEmergencySigner", "lowerPerformanceFee", "recoverSubaccount", "redepositToken", "removeEmergencySigner",
      "requestDeposit", "requestRedeem", "retryWithdrawal", "setAllowed", "setAutoExit", "setDepositsPaused",
      "setMetadataURI", "settle", "tightenRisk", "transfer", "transferFrom", "triggerAutoExit", "triggerDrawdownStop",
    ]);
  });

  it("trader-only and operator-only functions reject everyone else", async () => {
    const { vault } = await e.activeVault();
    for (const w of [e.owner, e.guardian, e.keeper, e.mallory]) {
      await reverts(vault.write.closeVault(as(w)), "Unauthorized");
      await reverts(vault.write.setMetadataURI(["x"], as(w)), "Unauthorized");
      await reverts(vault.write.setAllowed([[addr(w)], true], as(w)), "Unauthorized");
      await reverts(vault.write.tightenRisk([100, false, []], as(w)), "Unauthorized");
      await reverts(vault.write.lowerPerformanceFee([0], as(w)), "Unauthorized");
    }
    await reverts(vault.write.removeEmergencySigner(as(e.trader)), "Unauthorized");
    await reverts(vault.write.redepositToken([WETH], as(e.trader)), "Unauthorized");
  });

  it("owner bounds hold", async () => {
    await reverts(e.factory.write.setMinSeedAssets([19n * U]), "BadParams");
    await reverts(e.factory.write.setMinSeedAssets([10_001n * U]), "BadParams");
    await reverts(e.factory.write.setRelaySigner(["0x0000000000000000000000000000000000000000"]), "BadKey");
  });
});

describe("reentrancy", () => {
  it("a callback from the asset cannot re-enter any money function", async () => {
    const { vault } = await e.activeVault();
    await e.deposit(vault, e.alice, 1000n * U);
    await vault.write.requestDeposit([100n * U], as(e.bob));
    await vault.write.requestRedeem([500n * X18], as(e.alice));
    await e.settle(vault); await e.settle(vault);
    const call = (functionName: string, args: any[] = []) => encodeFunctionData({ abi: vault.abi, functionName, args } as any);
    const [, , publicFrom] = await vault.read.epochTimes();
    await e.networkHelpers.time.increaseTo(publicFrom);
    await e.nado.write.tick();
    await vault.write.setAutoExit([PRICE * 9n, 0n], as(e.alice));
    // each of these would succeed if called on its own right now
    for (const data of [call("claim", [addr(e.alice)]), call("claim", [addr(e.bob)]), call("settle"), call("triggerAutoExit", [addr(e.alice)])]) {
      const snapshot = await e.networkHelpers.takeSnapshot();
      await e.mallory.sendTransaction({ to: vault.address, data });
      await snapshot.restore();
      await e.usdt.write.setHook([vault.address, data]);
      await vault.write.claim([addr(e.alice)]);
      assert.ok((await e.usdt.read.hookCalls()) > 0n);
      assert.equal(await e.usdt.read.hookSucceeded(), false);
      await snapshot.restore();
    }
  });
});
