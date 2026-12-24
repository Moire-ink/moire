import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { encodeFunctionData } from "viem";
import { DAY, DEAD, HOUR, reverts, setup, Status, X18, type Env } from "./helpers/fixture.js";
import { addr, as, eventOf, FAR, launchToken, LEVEL_PRICES, vaultOfToken, ZERO } from "./helpers/shop.js";

const UNIT = X18 / 10n;
let e: Env, token: any, vault: any;
const boost = (power: number, hours: number, o: any = {}) =>
  e.boosts.write.boost([(o.vault ?? vault).address, power, hours, o.token ?? token.address, o.max ?? FAR], as(o.by ?? e.trader));
const quote = (power: number, hours: number): Promise<bigint> => e.boosts.read.quote([power, hours]);
const powerOf = (v = vault): Promise<bigint> => e.boosts.read.powerOf([v.address]);
const boostsOf = (v = vault): Promise<any[]> => e.boosts.read.boostsOf([v.address]);
/** The formula, written independently of the contract. */
const exact = (unit: bigint, power: number, hours: number, discount = 3000n, longest = 168n) => {
  const n = unit * BigInt(power) * BigInt(hours) * (10_000n * longest - discount * BigInt(hours));
  const d = 10_000n * longest;
  return (n + d - 1n) / d;
};
const another = (i: number) => e.activeVault({}, { tradingKey: addr(e.wallets[i]), setupKey: addr(e.wallets[i + 1]), setupWallet: e.wallets[i + 1] });

beforeEach(async () => {
  e = await setup();
  ({ vault } = await e.activeVault());
  token = await e.viem.deployContract("MockToken", ["PLAT", 18]);
  await launchToken(e, token, e.boosts.address);
  await e.boosts.write.setUnitPrice([token.address, UNIT]);
});

describe("buying a boost", () => {
  it("takes the quoted price, splits it like LevelManager, records and announces it", async () => {
    await e.levels.write.setBurnBps([7000]); // one source of truth
    const price = await quote(100, 24);
    const before = await token.read.balanceOf([addr(e.trader)]);
    const log = await eventOf(e, e.boosts.abi, await boost(100, 24, { max: price }), "Boosted");
    const now = await e.now();
    const burned = (price * 7000n + 9999n) / 10_000n;
    assert.deepEqual([log.vault, log.trader, log.token].map((x) => x.toLowerCase()), [vault.address, addr(e.trader), token.address].map((x) => x.toLowerCase()));
    assert.deepEqual([log.power, log.startedAt, log.endsAt, log.paid, log.burned], [100, now, now + BigInt(DAY), price, burned]);
    assert.equal(before - (await token.read.balanceOf([addr(e.trader)])), price);
    assert.equal(await token.read.balanceOf([DEAD]), burned);
    assert.equal(await token.read.balanceOf([addr(e.treasury)]), price - burned);
    assert.equal(await token.read.balanceOf([e.boosts.address]), 0n);
    assert.equal(await powerOf(), 100n);
    assert.deepEqual(await boostsOf(), [{ power: 100, startedAt: now, endsAt: now + BigInt(DAY) }]);
  });

  it("only the vault's trader, only our vaults, only while Active", async () => {
    for (const by of [e.owner, e.guardian, e.keeper, e.mallory]) await reverts(boost(10, 6, { by }), "NotTrader");
    await reverts(boost(10, 6, { vault: token }), "NotVault");
    const fresh = await e.createVault({}, { tradingKey: addr(e.wallets[12]), setupKey: addr(e.wallets[13]) });
    await reverts(boost(10, 6, { vault: fresh.vault }), "VaultNotActive");
    await vault.write.closeVault(as(e.trader));
    await reverts(boost(10, 6), "VaultNotActive");
  });

  it("protects the trader from a swapped token or a raised price", async () => {
    const price = await quote(10, 6);
    await reverts(boost(10, 6, { max: price - 1n }), "PriceTooHigh");
    await reverts(boost(10, 6, { token: e.usdt.address }), "TokenChangedMeanwhile");
    await e.boosts.write.setUnitPrice([token.address, UNIT + 1n]);
    await reverts(boost(10, 6, { max: price }), "PriceTooHigh");
  });

  it("enforces the limits on power and hours", async () => {
    for (const p of [0, 9, 501, 2 ** 32 - 1]) await reverts(boost(p, 6), "BadPower");
    for (const h of [0, 5, 169, 2 ** 32 - 1]) await reverts(boost(10, h), "BadHours");
    await reverts(quote(9, 6), "BadPower");
    await reverts(quote(10, 169), "BadHours");
    await boost(10, 6);
    await boost(500, 168);
  });

  it("a trader who cannot pay gets nothing", async () => {
    await token.write.setBlocked([addr(e.trader), true]);
    await reverts(boost(10, 6), "blocked");
    assert.equal(await powerOf(), 0n);
  });
});

describe("running boosts", () => {
  it("stack, and each ends on its own second", async () => {
    await boost(10, 6);
    const first = (await boostsOf())[0].endsAt;
    await boost(200, 12);
    assert.equal(await powerOf(), 210n);
    await e.networkHelpers.time.increaseTo(first - 1n);
    assert.equal(await powerOf(), 210n);
    await e.networkHelpers.time.increaseTo(first);
    assert.equal(await powerOf(), 200n);
    assert.deepEqual((await boostsOf()).map((b) => b.power), [200]);
    await e.networkHelpers.time.increase(6 * HOUR + 60);
    assert.equal(await powerOf(), 0n);
    assert.deepEqual(await boostsOf(), []);
  });

  it("at most 16 run at once; an expired slot is used again and a running one never overwritten", async () => {
    for (let i = 0; i < 16; i++) await boost(10 + i, i === 7 ? 6 : 100);
    await reverts(boost(10, 6), "TooManyBoosts");
    const total = await powerOf();
    await e.networkHelpers.time.increase(6 * HOUR + 60);
    assert.equal(await powerOf(), total - 17n);
    await boost(300, 100);
    assert.equal(await powerOf(), total - 17n + 300n);
    assert.deepEqual((await boostsOf()).map((b) => b.power).sort((a, b) => a - b), [10, 11, 12, 13, 14, 15, 16, 18, 19, 20, 21, 22, 23, 24, 25, 300]);
    await reverts(boost(10, 6), "TooManyBoosts");
    await e.networkHelpers.time.increase(8 * DAY);
    for (let i = 0; i < 16; i++) await boost(10, 6);
    assert.equal((await boostsOf()).length, 16);
    await reverts(boost(10, 6), "TooManyBoosts");
  });

  it("vaults do not affect each other, and nothing of the vault changes", async () => {
    const other = await another(12);
    const state = async () => [await vault.read.nav(), await vault.read.totalSupply(), await vault.read.config()];
    const before = await state();
    await boost(50, 6);
    await boost(70, 6, { vault: other.vault });
    assert.equal(await powerOf(), 50n);
    assert.equal(await powerOf(other.vault), 70n);
    assert.deepEqual(await state(), before);
  });

  it("KNOWN: a vault that starts closing keeps its number until the boost ends", async () => {
    await boost(50, 6);
    await vault.write.closeVault(as(e.trader));
    assert.equal(await vault.read.status(), Status.Closing);
    assert.equal(await powerOf(), 50n);
  });
});

describe("price", () => {
  it("is unit * power * hours less a discount proportional to the duration, rounded up", async () => {
    for (const unit of [1n, 3n, UNIT, 2n ** 128n - 1n]) {
      await e.boosts.write.setUnitPrice([token.address, unit]);
      for (const [p, h] of [[10, 6], [11, 7], [500, 168], [499, 167], [123, 45]] as const) assert.equal(await quote(p, h), exact(unit, p, h));
    }
    await e.boosts.write.setUnitPrice([token.address, 100n]);
    assert.equal(await quote(10, 168), 117_600n); // exactly 30% off 168000
    await e.boosts.write.setMaxDiscountBps([0]);
    assert.equal(await quote(10, 168), 168_000n);
  });

  it("has no cheaper route, for prices small enough that rounding would show", () => {
    // `exact` equals the contract, see above; here it covers every duration
    for (const unit of [1n, 7n, UNIT])
      for (const power of [10, 11, 499]) {
        const price = Array.from({ length: 169 }, (_, h) => exact(unit, power, h));
        for (let h = 6; h <= 168; h++) {
          assert.ok(price[h] > 0n);
          if (h > 6) assert.ok(price[h] > price[h - 1], "longer always costs more");
          for (let a = 6; h - a >= 6; a++) assert.ok(price[a] + price[h - a] >= price[h], "splitting time never saves");
          for (const part of [10, 100])
            if (power - part >= 10) assert.ok(exact(unit, part, h) + exact(unit, power - part, h) >= price[h], "splitting power never saves");
        }
      }
    // and at the outermost limits an owner can set
    for (let h = 2; h <= 720; h++) assert.ok(exact(10n, 1, h, 3000n, 720n) > exact(10n, 1, h - 1, 3000n, 720n));
  });

  it("is never zero, even at the smallest price, power and duration", async () => {
    await e.boosts.write.setLimits([1, 1, 1, 720]);
    await e.boosts.write.setUnitPrice([token.address, 1n]);
    assert.equal(await quote(1, 1), 1n);
    await boost(1, 1);
    assert.equal(await token.read.balanceOf([DEAD]), 1n);
  });
});

describe("not on sale", () => {
  it("without a token or a price", async () => {
    await e.boosts.write.setUnitPrice([token.address, 0n]);
    assert.equal(await quote(10, 6), 0n);
    await reverts(boost(10, 6), "NotOnSale");
    await e.boosts.write.setUnitPrice([token.address, UNIT]);
    await e.levels.write.setToken([ZERO, []]);
    assert.equal(await e.boosts.read.unitPrice(), 0n);
    assert.equal(await quote(10, 6), 0n);
    await reverts(boost(10, 6), "TokenNotSet");
    await reverts(boost(10, 6, { token: ZERO }), "TokenNotSet");
    await reverts(e.boosts.write.setUnitPrice([ZERO, 1n]), "TokenNotSet");
  });

  it("a new token never inherits the old price; running boosts stand", async () => {
    await boost(10, 24);
    const next: any = await e.viem.deployContract("MockToken", ["TWO", 6]);
    await launchToken(e, next, e.boosts.address);
    assert.equal(await e.boosts.read.unitPrice(), 0n);
    await reverts(boost(10, 6, { token: next.address }), "NotOnSale");
    assert.equal(await powerOf(), 10n);
    await reverts(e.boosts.write.setUnitPrice([token.address, 5n]), "TokenChangedMeanwhile"); // meant for the old one
    await e.boosts.write.setUnitPrice([next.address, 5n]);
    await boost(10, 6, { token: next.address });
    assert.equal(await powerOf(), 20n);
    await e.levels.write.setToken([token.address, LEVEL_PRICES]);
    assert.equal(await e.boosts.read.unitPrice(), 0n); // the first token's price is gone for good
  });
});

describe("tokens that misbehave", () => {
  it("fee on transfer, burnable and no-return tokens work, and leave nothing behind", async () => {
    for (const name of ["FeeToken", "BurnableToken", "NoReturnToken"]) {
      const t: any = await e.viem.deployContract(name as any);
      await launchToken(e, t, e.boosts.address);
      await e.boosts.write.setUnitPrice([t.address, 100n]);
      const price = await quote(10, 6);
      await boost(10, 6, { token: t.address });
      assert.equal(await t.read.balanceOf([e.boosts.address]), 0n);
      const [treasury, dead] = [await t.read.balanceOf([addr(e.treasury)]), await t.read.balanceOf([DEAD])];
      const half = (price + 1n) / 2n;
      if (name === "NoReturnToken") assert.deepEqual([dead, treasury], [half, price - half]);
      if (name === "BurnableToken") assert.deepEqual([dead, treasury, await t.read.totalSupply()], [0n, price - half, 10n ** 30n - half]);
      if (name === "FeeToken") assert.ok(treasury > 0n && treasury + dead < price);
    }
    assert.equal(await powerOf(), 30n);
  });

  it("a callback cannot re-enter, even if the trader is the token itself", async () => {
    const own = await vaultOfToken(e, token, e.boosts.address);
    const args = [own.vault.address, 10, 6, token.address, FAR] as const;
    const data = encodeFunctionData({ abi: e.boosts.abi, functionName: "boost", args } as any);
    await e.client.call({ account: token.address, to: e.boosts.address, data }); // succeeds on its own
    await token.write.setHook([e.boosts.address, data]);
    await e.boosts.write.boost(args as any, own.self);
    assert.ok((await token.read.hookCalls()) > 0n);
    assert.equal(await token.read.hookSucceeded(), false);
    assert.equal(await powerOf(own.vault), 10n);
  });
});

describe("owner of BoostManager", () => {
  it("bounds hold", async () => {
    for (const l of [[0, 1, 1, 1], [2, 1, 1, 1], [1, 10_001, 1, 1], [1, 1, 0, 1], [1, 1, 2, 1], [1, 1, 1, 721]] as const)
      await reverts(e.boosts.write.setLimits([...l]), "BadLimits");
    await reverts(e.boosts.write.setMaxDiscountBps([3001]), "BadDiscount");
    await reverts(e.boosts.write.setUnitPrice([token.address, 2n ** 128n]), "BadPrice");
    await e.boosts.write.setLimits([1, 10_000, 1, 720]);
    await e.boosts.write.setUnitPrice([token.address, 2n ** 128n - 1n]);
    assert.ok((await quote(10_000, 720)) > 0n); // no overflow
  });

  it("changes emit events and leave running boosts alone; nothing can add, end or refund one", async () => {
    await boost(500, 168);
    const running = await boostsOf();
    assert.deepEqual(await eventOf(e, e.boosts.abi, await e.boosts.write.setLimits([1, 2, 1, 2]), "LimitsChanged"), { minPower: 1, maxPower: 2, minHours: 1, maxHours: 2 });
    assert.deepEqual(await eventOf(e, e.boosts.abi, await e.boosts.write.setMaxDiscountBps([1]), "MaxDiscountChanged"), { maxDiscountBps: 1 });
    assert.equal((await eventOf(e, e.boosts.abi, await e.boosts.write.setUnitPrice([token.address, 7n]), "UnitPriceChanged")).unitPrice, 7n);
    assert.deepEqual(await boostsOf(), running);
    const writes = e.boosts.abi.filter((x: any) => x.type === "function" && x.stateMutability === "nonpayable").map((x: any) => x.name).sort();
    assert.deepEqual(writes, ["boost", "setLimits", "setMaxDiscountBps", "setUnitPrice"]);
  });

  it("is whoever PlatformAdmin says, also after transferEverything, and so is the treasury", async () => {
    for (const w of [e.trader, e.guardian, e.mallory]) {
      await reverts(e.boosts.write.setUnitPrice([token.address, 1n], as(w)), "NotOwner");
      await reverts(e.boosts.write.setMaxDiscountBps([1], as(w)), "NotOwner");
      await reverts(e.boosts.write.setLimits([1, 1, 1, 1], as(w)), "NotOwner");
    }
    await e.admin.write.transferEverything([addr(e.bob)]);
    await reverts(e.boosts.write.setUnitPrice([token.address, 1n]), "NotOwner");
    await e.boosts.write.setUnitPrice([token.address, 100n], as(e.bob));
    await boost(10, 6);
    assert.ok((await token.read.balanceOf([addr(e.bob)])) > 0n);
    assert.equal(await token.read.balanceOf([addr(e.treasury)]), 0n);
  });
});
