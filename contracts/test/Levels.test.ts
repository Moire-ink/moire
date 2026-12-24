import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { DEAD, reverts, setup, U, X18, type Env } from "./helpers/fixture.js";

const ZERO = "0x0000000000000000000000000000000000000000";
const CAPS = [20_000n, 50_000n, 100_000n, 250_000n, 500_000n, 1_000_000n].map((c) => c * U);
const PRICES = [0n, 100n, 200n, 400n, 800n, 1600n].map((p) => p * X18);

describe("PlatformAdmin", () => {
  let e: Env;
  beforeEach(async () => { e = await setup(); });

  it("transferOwnership is immediate and one step", async () => {
    await e.admin.write.transferOwnership([e.alice.account.address]);
    assert.equal((await e.admin.read.owner()).toLowerCase(), e.alice.account.address);
    await reverts(e.admin.write.setTreasury([e.owner.account.address]), "NotOwner");
    await e.admin.write.setTreasury([e.bob.account.address], { account: e.alice.account });
    await e.levels.write.addLevel([ZERO, 2_000_000n * U, 0n], { account: e.alice.account });
    await e.factory.write.setPlatformFeeBps([5], { account: e.alice.account });
    await reverts(e.levels.write.addLevel([ZERO, 3_000_000n * U, 0n]), "NotOwner");
    await reverts(e.factory.write.setPlatformFeeBps([5]), "NotOwner");
  });

  it("transferEverything moves owner, treasury and guardian together", async () => {
    await e.admin.write.transferEverything([e.alice.account.address]);
    for (const role of ["owner", "treasury", "guardian"] as const)
      assert.equal((await e.admin.read[role]()).toLowerCase(), e.alice.account.address);
    assert.equal(await e.admin.read.isKeeper([e.keeper.account.address]), true);
  });

  it("rejects the zero address and strangers everywhere", async () => {
    await reverts(e.admin.write.transferOwnership([ZERO]), "ZeroAddress");
    await reverts(e.admin.write.transferEverything([ZERO]), "ZeroAddress");
    await reverts(e.admin.write.setTreasury([ZERO]), "ZeroAddress");
    await reverts(e.admin.write.setGuardian([ZERO]), "ZeroAddress");
    await reverts(e.admin.write.setKeeper([ZERO, true]), "ZeroAddress");
    const m = { account: e.mallory.account };
    const a = e.mallory.account.address;
    await reverts(e.admin.write.transferOwnership([a], m), "NotOwner");
    await reverts(e.admin.write.transferEverything([a], m), "NotOwner");
    await reverts(e.admin.write.setTreasury([a], m), "NotOwner");
    await reverts(e.admin.write.setGuardian([a], m), "NotOwner");
    await reverts(e.admin.write.setKeeper([a, true], m), "NotOwner");
    await reverts(e.levels.write.setFactory([a], m), "NotOwner");
    await reverts(e.levels.write.addLevel([ZERO, 10n ** 15n, 1n], m), "NotOwner");
    await reverts(e.levels.write.setToken([ZERO, []], m), "NotOwner");
    await reverts(e.levels.write.setPrice([a, 2, 1n], m), "NotOwner");
    await reverts(e.levels.write.setBurnBps([6000], m), "NotOwner");
    await reverts(e.levels.write.setFeeRaisePrice([a, 1n], m), "NotOwner");
    await reverts(e.levels.write.setFeeRaiseDelay([86400n], m), "NotOwner");
    await reverts(e.factory.write.setRelaySigner([a], m), "NotOwner");
    await reverts(e.factory.write.setMinSeedAssets([100n * U], m), "NotOwner");
    await reverts(e.factory.write.setPlatformFeeBps([1], m), "NotOwner");
    await reverts(e.factory.write.setCreationPaused([true], m), "NotOwner");
  });
});

describe("LevelManager", () => {
  let e: Env;
  let vault: any;
  let token: any;
  const asTrader = () => ({ account: e.trader.account });
  beforeEach(async () => {
    e = await setup();
    ({ vault } = await e.activeVault());
    token = await e.viem.deployContract("MockToken", ["PLAT", 18]);
    await token.write.mint([e.trader.account.address, 1_000_000n * X18]);
    await token.write.approve([e.levels.address, 2n ** 200n], asTrader());
  });
  const up = (t = token.address, max = 2n ** 200n) => e.levels.write.upgrade([vault.address, t, max], asTrader());

  it("launches with six levels, everyone at level 1", async () => {
    assert.equal(await e.levels.read.levelCount(), 6);
    for (let i = 0; i < 6; i++) assert.equal(await e.levels.read.capOfLevel([i + 1]), CAPS[i]);
    assert.equal(await e.levels.read.levelOf([vault.address]), 1);
    assert.equal(await e.levels.read.capOf([vault.address]), CAPS[0]);
    await reverts(e.levels.read.capOfLevel([0]), "BadLevel");
    await reverts(e.levels.read.priceOf([7]), "BadLevel");
  });

  it("blocks upgrades while the token is unset, everything else works", async () => {
    await reverts(up(), "TokenNotSet");
    await reverts(up("0x0000000000000000000000000000000000000000"), "TokenNotSet");
    assert.equal(await e.deposit(vault, e.alice, 100n * U), 100n * X18);
  });

  it("splits the price between burn and treasury and raises the cap by one level", async () => {
    await e.levels.write.setToken([token.address, PRICES]);
    await e.levels.write.setBurnBps([7000]);
    await up();
    assert.equal(await e.levels.read.levelOf([vault.address]), 2);
    assert.equal(await e.levels.read.capOf([vault.address]), CAPS[1]);
    assert.equal(await token.read.balanceOf([DEAD]), 70n * X18);
    assert.equal(await token.read.balanceOf([e.treasury.account.address]), 30n * X18);
    assert.equal(await token.read.balanceOf([e.levels.address]), 0n);
  });

  it("protects the trader from a swapped token or a raised price", async () => {
    await e.levels.write.setToken([token.address, PRICES]);
    const other = await e.viem.deployContract("MockToken", ["OTHER", 6]);
    await e.levels.write.setPrice([token.address, 2, 101n * X18]);
    await reverts(up(token.address, 100n * X18), "PriceTooHigh");
    await e.levels.write.setToken([other.address, PRICES]);
    await reverts(up(token.address), "TokenChangedMeanwhile");
  });

  it("keeps bought levels when the token changes, any number of times", async () => {
    await e.levels.write.setToken([token.address, PRICES]);
    await up();
    const second = await e.viem.deployContract("MockToken", ["TWO", 6]);
    await second.write.mint([e.trader.account.address, 10n ** 12n]);
    await second.write.approve([e.levels.address, 10n ** 12n], asTrader());
    await e.levels.write.setToken([second.address, [0n, 1n, 5n, 6n, 7n, 8n]]);
    assert.equal(await e.levels.read.levelOf([vault.address]), 2);
    await up(second.address);
    assert.equal(await e.levels.read.levelOf([vault.address]), 3);
    assert.equal(await second.read.balanceOf([DEAD]), 3n); // 50% of 5, rounded up
    await e.levels.write.setToken(["0x0000000000000000000000000000000000000000", []]);
    await reverts(up(second.address), "TokenNotSet");
    assert.equal(await e.levels.read.levelOf([vault.address]), 3);
    await e.levels.write.setToken([token.address, PRICES]);
    await up();
    assert.equal(await e.levels.read.levelOf([vault.address]), 4);
  });

  it("handles burnable, fee-on-transfer and no-return tokens", async () => {
    const burnable = await e.viem.deployContract("BurnableToken");
    const fee = await e.viem.deployContract("FeeToken");
    const odd = await e.viem.deployContract("NoReturnToken");
    for (const t of [burnable, fee, odd] as any[]) {
      await t.write.mint([e.trader.account.address, 10_000n * X18]);
      await t.write.approve([e.levels.address, 10_000n * X18], asTrader());
      await e.levels.write.setToken([t.address, PRICES]);
      await up(t.address);
      assert.equal(await t.read.balanceOf([e.levels.address]), 0n);
    }
    assert.equal(await e.levels.read.levelOf([vault.address]), 4);
    const T = e.treasury.account.address;
    assert.equal(await burnable.read.totalSupply(), 9950n * X18); // truly burned
    assert.equal(await burnable.read.balanceOf([DEAD]), 0n);
    assert.equal(await fee.read.balanceOf([T]), 81n * X18); // 200 -10% -> 180, half, -10% again
    assert.equal(await odd.read.balanceOf([DEAD]), 200n * X18); // burn() silently did nothing
    assert.equal(await odd.read.balanceOf([T]), 200n * X18);
  });

  it("only the vault's trader can upgrade, only real vaults, one level at a time to the top", async () => {
    await e.levels.write.setToken([token.address, PRICES]);
    await reverts(e.levels.write.upgrade([vault.address, token.address, 2n ** 200n], { account: e.mallory.account }), "NotTrader");
    await reverts(e.levels.write.upgrade([token.address, token.address, 2n ** 200n], asTrader()), "NotVault");
    for (let level = 2; level <= 6; level++) {
      await up();
      assert.equal(await e.levels.read.levelOf([vault.address]), level);
    }
    await reverts(up(), "BadLevel");
  });

  it("appends levels above 1M immediately, and existing vaults can move into them", async () => {
    await e.levels.write.setToken([token.address, PRICES]);
    for (let i = 0; i < 5; i++) await up();
    await e.levels.write.addLevel([token.address, 5_000_000n * U, 3200n * X18]);
    assert.equal(await e.levels.read.levelCount(), 7);
    await up();
    assert.equal(await e.levels.read.capOf([vault.address]), 5_000_000n * U);
  });

  it("never changes, lowers or removes a cap", async () => {
    await reverts(e.levels.write.addLevel([ZERO, 1_000_000n * U, 0n]), "BadCap");
    await reverts(e.levels.write.addLevel([ZERO, 999_999n * U, 0n]), "BadCap");
    await reverts(e.levels.write.addLevel([ZERO, 10n ** 24n + 1n, 0n]), "BadCap");
    await e.levels.write.addLevel([ZERO, 2_000_000n * U, 0n]);
    await reverts(e.levels.write.addLevel([ZERO, 2_000_000n * U, 0n]), "BadCap");
    for (let i = 0; i < 6; i++) assert.equal(await e.levels.read.capOfLevel([i + 1]), CAPS[i]);
    const names = e.levels.abi.filter((x: any) => x.type === "function" && x.stateMutability === "nonpayable").map((x: any) => x.name).sort();
    assert.deepEqual(names, [
      "addLevel", "cancelFeeRaise", "dropFeeRaise", "scheduleFeeRaise", "setBurnBps", "setFactory", "setFeeRaiseDelay",
      "setFeeRaisePrice", "setPrice", "setToken", "takeFeeRaise", "upgrade",
    ]);
  });

  it("validates prices, burn share, token and wiring", async () => {
    await reverts(e.levels.write.setBurnBps([4999]), "BadBurn");
    await reverts(e.levels.write.setBurnBps([10001]), "BadBurn");
    await reverts(e.levels.write.setToken([token.address, PRICES.slice(1)]), "BadPrices");
    await reverts(e.levels.write.setToken([token.address, [1n, ...PRICES.slice(1)]]), "BadPrices");
    await reverts(e.levels.write.setToken([token.address, [0n, 0n, 1n, 1n, 1n, 1n]]), "BadPrice");
    await reverts(e.levels.write.setToken([e.alice.account.address, PRICES]), "NotAContract");
    await reverts(e.levels.write.setFactory([e.factory.address]), "AlreadySet");
    await e.levels.write.setToken([token.address, PRICES]);
    await reverts(e.levels.write.setPrice([token.address, 2, 0n]), "BadPrice");
    await reverts(e.levels.write.setPrice([token.address, 1, 5n]), "BadLevel");
    await reverts(e.levels.write.setPrice([token.address, 7, 5n]), "BadLevel");
    await reverts(e.levels.write.addLevel([token.address, 2_000_000n * U, 0n]), "BadPrice");
  });

  it("a price or a new level never lands on a token the owner did not mean", async () => {
    const other = await e.viem.deployContract("MockToken", ["OTHER", 6]);
    await reverts(e.levels.write.setPrice([token.address, 2, 5n]), "TokenNotSet");
    await reverts(e.levels.write.setPrice([ZERO, 2, 5n]), "TokenNotSet");
    await reverts(e.levels.write.addLevel([token.address, 2_000_000n * U, 5n]), "TokenChangedMeanwhile");
    await e.levels.write.setToken([token.address, PRICES]);
    await reverts(e.levels.write.addLevel([ZERO, 2_000_000n * U, 5n]), "TokenChangedMeanwhile");
    await e.levels.write.setToken([other.address, PRICES]);
    await reverts(e.levels.write.setPrice([token.address, 2, 5n]), "TokenChangedMeanwhile");
    await reverts(e.levels.write.addLevel([token.address, 2_000_000n * U, 5n]), "TokenChangedMeanwhile");
    assert.equal(await e.levels.read.priceOf([2]), PRICES[1]);
    assert.equal(await e.levels.read.levelCount(), 6);
    await e.levels.write.setPrice([other.address, 2, 5n]);
    assert.equal(await e.levels.read.priceOf([2]), 5n);
  });

  it("a token that calls back cannot buy two levels for one payment", async () => {
    await e.levels.write.setToken([token.address, PRICES]);
    const { encodeFunctionData } = await import("viem");
    await token.write.setHook([e.levels.address, encodeFunctionData({ abi: e.levels.abi, functionName: "upgrade", args: [vault.address, token.address, 2n ** 200n] })]);
    await up();
    assert.equal(await token.read.hookSucceeded(), false);
    assert.equal(await e.levels.read.levelOf([vault.address]), 2);
  });
});
