import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { isAddressEqual, parseEventLogs } from "viem";
import { BTC, DAY, HOUR, setup, Status, U, X18 } from "./helpers/fixture.js";

/** Reproducible: rerun one case with SEEDS=<seed>. More steps with STEPS=<n>. */
const SEEDS = (process.env.SEEDS ?? "1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20").split(",").map(Number);
const STEPS = Number(process.env.STEPS ?? 300);

function rng(seed: number) {
  let a = seed * 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function run(seed: number) {
  const e: any = await setup();
  const r = rng(seed);
  const int = (a: number, b: number) => a + Math.floor(r() * (b - a + 1));
  const pick = <T,>(list: T[]) => list[int(0, list.length - 1)];
  let rate = pick([0, 1500, 2500]); // what the model says is in force
  const { vault, sub } = await e.activeVault({ performanceFeeBps: rate, maxDrawdownBps: 7500 });
  // What Nado takes for a withdrawal. Raised in every fourth history, above what a closing vault writes off otherwise
  const nadoFee = seed % 8 === 7 ? 7n * U : seed % 4 === 3 ? 3n * U : U, writtenOff = nadoFee > 2n * U ? nadoFee : 2n * U;
  await e.nado.write.setSlowModeFee([nadoFee]);
  const plat = await e.viem.deployContract("MockToken", ["PLAT", 18]);
  await plat.write.mint([e.trader.account.address, 10n ** 30n]);
  await plat.write.approve([e.levels.address, 10n ** 30n], e.trader);
  await e.levels.write.setToken([plat.address, [0n, 1n, 1n, 1n, 1n, 1n]]);
  await e.levels.write.setFeeRaisePrice([plat.address, X18]);
  let raise: { bps: number; notBefore: bigint } | undefined;
  const lots = new Map<string, { epoch: bigint; shares: bigint; time: bigint }[]>(); // requested exits
  await e.usdt.write.mint([e.keeper.account.address, 1000n * U]); // a retry may have to pay Nado's fee
  await e.usdt.write.approve([vault.address, 1000n * U], e.keeper);
  const users = [e.trader, e.alice, e.bob, e.carol];
  const everyone = [...users, e.treasury];
  const A = (w: any) => w.account.address;
  const START = 10_000_000n * U;
  let pnl = 0n; // 18 decimals, every profit and loss we inject
  let donated = 0n;
  const uncollected = new Map<bigint, bigint>(); // Nado's withdrawal fees each epoch's leavers have not covered yet
  const succeeded: Record<string, number> = {};
  const history: string[] = [];

  /** Runs something that may ask for an exit and notes when that was. */
  async function exits(w: any, send: () => Promise<any>) {
    const receipt = await e.client.getTransactionReceipt({ hash: await send() });
    const list = lots.get(A(w)) ?? [];
    for (const l of parseEventLogs({ abi: vault.abi, logs: receipt.logs, eventName: "RedeemRequested" }) as any) {
      const { epoch, shares } = l.args;
      const current = await vault.read.currentEpoch();
      if (list.some((lot) => lot.epoch >= current && lot.epoch !== epoch)) broken(`an open exit left its epoch for ${epoch}`);
      list.push({ epoch, shares, time: await e.now() });
    }
    lots.set(A(w), list);
  }

  /** The fee of one settlement against the rate in force before it, and every change of the rate. */
  async function settling(send: () => Promise<any>) {
    const [supply, mark] = await Promise.all([vault.read.totalSupply(), vault.read.highWaterMark()]);
    const { performanceFeeBps } = await vault.read.config();
    if (performanceFeeBps !== rate) broken(`rate is ${performanceFeeBps}, not ${rate}`);
    const result = await send();
    const receipt = result.logs ? result : await e.client.getTransactionReceipt({ hash: result });
    const [{ args }] = parseEventLogs({ abi: vault.abi, logs: receipt.logs, eventName: "EpochSettled" }) as any;
    const price = ((args.nav + 1n) * 10n ** 36n) / (supply + 10n ** 12n);
    const profit = price > mark ? ((price - mark) * supply) / 10n ** 36n : 0n;
    const taken: bigint = (BigInt(args.feeShares) * (args.nav + 1n)) / (supply + args.feeShares + 10n ** 12n);
    if (taken * 10_000n > profit * BigInt(rate) + 10_000n) broken(`took ${taken} of ${profit} at ${rate}`);
    if (args.feeShares > 0n) succeeded.charged = (succeeded.charged ?? 0) + 1;
    const next = (await vault.read.config()).performanceFeeBps;
    if (next !== rate) {
      const { timestamp } = await e.client.getBlock({ blockNumber: receipt.blockNumber });
      if (!raise || next !== raise.bps || timestamp < raise.notBefore) return broken(`unannounced raise to ${next}`);
      for (const [who, list] of lots) {
        const late = list.filter((l) => l.time >= raise!.notBefore).reduce((sum, l) => sum + l.shares, 0n);
        const unpaid = await vault.read.pendingRedeem([who]);
        if (unpaid > late + 1000n) broken(`raised before an earlier exit was paid: ${unpaid} > ${late}`);
        if (unpaid > 0n) succeeded.raisedPastLaterExits = (succeeded.raisedPastLaterExits ?? 0) + 1;
      }
      rate = next;
      raise = undefined;
      succeeded.raised = (succeeded.raised ?? 0) + 1;
    }
    if (rate > 2500) broken(`rate ${rate}`);
  }
  /**
   * What the vault is worth, worked out without asking it: equity on Nado, own cash, a deposit on its way, and what the leavers at the head
   * of the line will give back of Nado's fees, at most a tenth of what their shares are worth. `uncovered` is the part above that tenth.
   */
  async function worth() {
    const [btc, quote, btcQuote, [, , price], held, reserved, supply, [epoch, unpaid], [, upTo, count], status, sharePrice] = await Promise.all([
      e.nado.read.amounts([BTC, sub]), e.nado.read.amounts([0, sub]), e.nado.read.vQuotes([BTC, sub]), e.nado.read.markets([BTC]), e.usdt.read.balanceOf([vault.address]),
      vault.read.reservedAssets(), vault.read.totalSupply(), vault.read.oldestRedemption(), e.nado.read.getSlowModeTx([0n]), vault.read.status(), vault.read.sharePrice(),
    ]);
    const cash = BigInt(held) - BigInt(reserved), onNado = BigInt(quote) + BigInt(btcQuote) + (BigInt(btc) * BigInt(price)) / X18, equity = onNado > 0n ? onNado / 10n ** 12n : 0n;
    if (status === Status.Closed) return { nav: cash, equity, balances: cash, supply, sharePrice, status, raw: 0n, unpaid: 0n, uncovered: 0n, waiting: false, debt: 0n };
    let travelling = 0n;
    for (let i = upTo; i < count; i++) {
      const [item] = await e.nado.read.getSlowModeTx([i]);
      if (item.tx.startsWith("0x01")) travelling += BigInt(`0x${item.tx.slice(-64)}`);
    }
    const raw = unpaid > 0n ? uncollected.get(epoch) ?? 0n : 0n, balances = equity + cash, back = givenBack(raw, unpaid, balances, supply);
    return { nav: balances + travelling + back, equity, balances, supply, sharePrice, status, raw, unpaid, uncovered: raw - back, waiting: unpaid > 0n, debt: onNado < 0n ? -onNado / 10n ** 12n : 0n };
  }
  /** What the owners of `unpaid` waiting shares give back of `raw` fees: at most a tenth of what the shares are worth. */
  function givenBack(raw: bigint, unpaid: bigint, balances: bigint, supply: bigint) {
    const tenth = (unpaid * (balances + 1n)) / (supply + 10n ** 12n) / 10n;
    return raw < tenth ? raw : tenth;
  }
  /** USDT0 that `shares` lose when the price goes from `a` to `b`. */
  const lost = (a: bigint, b: bigint, shares: bigint) => ((a - b) * (shares + 10n ** 12n)) / 10n ** 36n;
  let last: Awaited<ReturnType<typeof worth>>;
  /**
   * After every step: only the market and a performance fee make a share cheaper. Nado's withdrawal fee does so by the part that its leavers
   * do not cover, which is what goes above a tenth of their payment, or all of it when a closing vault is emptied with nobody waiting.
   * A fee paid by whoever called `retryWithdrawal` costs neither the leavers nor those who stay anything.
   * That tenth is counted in the price before a performance fee is taken, and the new shares make the waiting ones cheaper: the tenth shrinks
   * with them. By how much follows from the number of new shares, and it can never be more than Nado's fees themselves.
   * KNOWN, and not about fees: a debt on Nado (a loss beyond the collateral there) counts as zero in `nav()`, until a settlement sends money to
   * Nado and the debt takes its part. Those who left in between were paid without it. `debtRepaid` counts how often that happens.
   */
  async function follow(step: string, fromBlock: bigint) {
    const logs: any[] = parseEventLogs({ abi: [...vault.abi, ...e.redemptionQueue.abi] as any, logs: await e.client.getLogs({ address: vault.address, fromBlock }) });
    const [head, unpaid]: [bigint, bigint] = await vault.read.oldestRedemption();
    let settled = 0n, asked = 0n, fromCaller = false, from = last.sharePrice, shrunk = 0n;
    for (const { eventName, args, transactionHash } of logs) {
      if (eventName === "EpochSettled") {
        settled = args.sharePrice;
        const fee = (args.feeShares * settled) / 10n ** 36n;
        // A vault that closes writes off what is too little to withdraw
        const dust = (await vault.read.status()) === Status.Closed && last.equity <= writtenOff ? last.equity : 0n;
        const { raw, unpaid: waiting, balances, supply } = last;
        const counted = givenBack(raw, waiting, balances - dust, supply);
        shrunk = counted - givenBack(raw, waiting, balances - dust, supply + args.feeShares);
        const loss = lost(from, settled, last.supply);
        if (loss > fee + dust + givenBack(raw, waiting, balances, supply) - counted + 5n) broken(`${step} settled at ${settled} after ${from}: ${loss} less, with a performance fee of ${fee}`);
        from = settled;
      } else if (eventName === "WithdrawalSubmitted") {
        asked++;
        const { logs: all } = await e.client.getTransactionReceipt({ hash: transactionHash });
        fromCaller = parseEventLogs({ abi: e.usdt.abi, logs: all, eventName: "Transfer" }).some((l: any) => isAddressEqual(l.address, e.usdt.address) && isAddressEqual(l.args.to, vault.address));
        if (unpaid > 0n && !fromCaller) uncollected.set(head, (uncollected.get(head) ?? 0n) + nadoFee);
        if (unpaid > 0n && args.epoch !== head) broken(`epoch ${args.epoch} was charged, but ${head} is first in line`);
      } else if (eventName === "RedemptionPaid" && settled > 0n) {
        const whole = (args.shares * settled) / 10n ** 36n, owed = uncollected.get(args.epoch) ?? 0n, tenth = (args.assets + args.fees) / 10n;
        if (whole - args.assets - args.fees > 1n || args.assets + args.fees - whole > 1n) broken(`leavers got ${args.assets} and paid ${args.fees} out of ${whole}`);
        if (args.fees !== (owed < tenth ? owed : tenth)) broken(`leavers paid ${args.fees} of ${owed}, a tenth is ${tenth}`);
        uncollected.set(args.epoch, owed - args.fees);
      }
    }
    if (asked > 1n) broken(`${asked} withdrawals in one step`);
    const next = await worth(), nav = await vault.read.nav();
    if (nav - next.nav > 2n || next.nav - nav > 2n) broken(`${step}: nav() is ${nav}, not ${next.nav}`);
    // The tenth shrinks with the vault, so past it one fee can take up to 1.1
    const most = nadoFee + nadoFee / 10n, allowed = asked === 0n || fromCaller ? 0n : !next.waiting ? nadoFee : next.uncovered < most ? next.uncovered : most;
    if (asked) did(fromCaller ? "feeFromCaller" : !next.waiting ? "feeWithoutLeavers" : allowed ? "feeAboveTheCap" : "feeCovered");
    const loss = lost(from, next.sharePrice, next.supply);
    if (shrunk) did("tenthShrunk");
    const repaid = step !== "price" && last.debt > next.debt ? last.debt - next.debt : 0n;
    if (repaid) did("debtRepaid");
    if (step !== "price" && loss > allowed + shrunk + repaid + 5n)
      broken(`${step} cost those who stay ${loss}; a withdrawal fee explains ${allowed}, a performance fee ${shrunk} more, a debt on Nado ${repaid}`);
    last = next;
  }
  const did = (what: string) => { succeeded[what] = (succeeded[what] ?? 0) + 1; };
  /** Reverts are swallowed below; a broken rule about fees must not be. */
  let violation: string | undefined;
  function broken(what: string) { violation ??= what; }

  const actions: Record<string, () => Promise<unknown>> = {
    deposit: async () => vault.write.requestDeposit([BigInt(int(10_000_000, 3_000_000_000))], pick(users)),
    cancelDeposit: async () => vault.write.cancelDeposit(pick(users)),
    redeem: async () => {
      const w = pick(users);
      const balance = await vault.read.balanceOf([A(w)]);
      if (balance === 0n) throw new Error("skip");
      return exits(w, () => vault.write.requestRedeem([r() < 0.3 ? balance : (balance * BigInt(int(1, 999))) / 1000n + 1n], w));
    },
    /** A few USDT0: a tenth of that does not cover a withdrawal fee. */
    redeemLittle: async () => {
      const w = pick(users);
      const [balance, price] = await Promise.all([vault.read.balanceOf([A(w)]), vault.read.sharePrice()]);
      const shares = (BigInt(int(3_000_000, 11_000_000)) * 10n ** 36n) / BigInt(price);
      if (balance < shares) throw new Error("skip");
      return exits(w, () => vault.write.requestRedeem([shares], w));
    },
    cancelRedeem: async () => {
      const w = pick(users);
      await vault.write.cancelRedeem(w);
      const epoch = await vault.read.currentEpoch();
      lots.set(A(w), lots.get(A(w))!.filter((l) => l.epoch < epoch));
    },
    claim: async () => vault.write.claim([A(pick(users))]),
    transfer: async () => {
      const w = pick(users);
      return vault.write.transfer([A(pick(users)), (await vault.read.balanceOf([A(w)])) / BigInt(int(1, 9))], w);
    },
    donate: async () => {
      const amount = BigInt(int(1, 50_000_000));
      await e.usdt.write.transfer([vault.address, amount], e.mallory);
      donated += amount;
    },
    price: async () => {
      const position = await e.nado.read.amounts([BTC, sub]);
      const [, , old] = await e.nado.read.markets([BTC]);
      const next = (old * BigInt(int(930, 1070))) / 1000n;
      const before = (BigInt(position) * old) / X18;
      await e.nado.write.setPrice([BTC, next]);
      pnl += (position * next) / X18 - before;
    },
    trade: async () => {
      const position = await e.nado.read.amounts([BTC, sub]);
      const [, , price] = await e.nado.read.markets([BTC]);
      const equity = (await vault.read.nav()) * 10n ** 12n;
      const target = r() < 0.4 ? 0n : (((equity * BigInt(int(-300, 300))) / 100n) * X18) / price;
      const size = target - position;
      const cost = (size * price) / X18;
      await e.nado.write.trade([sub, BTC, size, price]);
      pnl += (target * price) / X18 - (BigInt(position) * price) / X18 - cost;
    },
    settle: async () => settling(() => e.settle(vault, { process: false })),
    publicSettle: async () => {
      const [, , from] = await vault.read.epochTimes();
      if ((await e.now()) < from) await e.networkHelpers.time.increaseTo(from);
      await e.nado.write.tick();
      return settling(() => vault.write.settle(e.mallory));
    },
    process: async () => e.nado.write.process([BigInt(int(1, 3))]),
    processMore: async () => e.nado.write.processAll(),
    failWithdrawal: async () => {
      // the next entry fails silently; only withdrawals, since a failed deposit would lose the money itself
      const [, upTo, count] = await e.nado.read.getSlowModeTx([0n]);
      if (upTo === count) throw new Error("skip");
      const [item] = await e.nado.read.getSlowModeTx([upTo]);
      if (!item.tx.startsWith("0x02")) throw new Error("skip");
      await e.nado.write.setFailNext([true]);
      await e.nado.write.process([1n]);
      if (r() < 0.7) await actions.retry();
    },
    retry: async () => { await e.nado.write.tick(); return vault.write.retryWithdrawal(e.keeper); },
    wait: async () => e.networkHelpers.time.increase(int(60, r() < 0.1 ? 2 * DAY : 4000)),
    autoExit: async () => {
      const w = pick(users);
      const p = await vault.read.sharePrice();
      await vault.write.setAutoExit([(p * BigInt(int(94, 106))) / 100n, 0n], w);
      await e.nado.write.tick();
      return exits(w, () => vault.write.triggerAutoExit([A(w)], e.mallory));
    },
    scheduleRaise: async () => {
      if (raise && r() < 0.95) throw new Error("skip"); // a new one would restart the notice
      const bps = int(1, 2500);
      await e.levels.write.scheduleFeeRaise([vault.address, bps, plat.address, X18], e.trader);
      raise = { bps, notBefore: (await e.now()) + (await e.levels.read.feeRaiseDelay()) };
    },
    cancelRaise: async () => {
      if (r() < 0.85) throw new Error("skip");
      await e.levels.write.cancelFeeRaise([vault.address], e.trader);
      raise = undefined;
    },
    lowerFee: async () => {
      if (r() < 0.7) throw new Error("skip");
      const bps = int(0, 2500);
      await vault.write.lowerPerformanceFee([bps], e.trader);
      rate = bps;
      raise = undefined;
    },
    ownerDelay: async () => r() < 0.8 ? Promise.reject(new Error("skip")) : e.levels.write.setFeeRaiseDelay([BigInt(pick([DAY, DAY, DAY, int(DAY, 7 * DAY)]))]),
    nextDay: async () => {
      if (!raise || raise.notBefore < (await e.now())) throw new Error("skip");
      return e.networkHelpers.time.increase(DAY);
    },
  };

  async function check(where: string) {
    const context = `seed ${seed}, ${where}\n${history.slice(-12).join("\n")}`;
    assert.equal(violation, undefined, context);
    const [held, reserved, supply, [pendingAssets, pendingShares]] = await Promise.all([
      e.usdt.read.balanceOf([vault.address]), vault.read.reservedAssets(), vault.read.totalSupply(), vault.read.totalPending(),
    ]);
    let owed = 0n, waiting = 0n, shares = 0n, unclaimed = 0n, unpaid = 0n;
    for (const w of everyone) {
      const [s, a] = await vault.read.claimable([A(w)]);
      unclaimed += s;
      owed += a;
      waiting += await vault.read.pendingDeposit([A(w)]);
      unpaid += await vault.read.pendingRedeem([A(w)]);
      shares += await vault.read.balanceOf([A(w)]);
    }
    const escrow = await vault.read.balanceOf([vault.address]);
    assert.ok(held >= reserved, `holds ${held} < reserved ${reserved}: ${context}`);
    assert.ok(owed + waiting <= reserved, `owes ${owed + waiting} > reserved ${reserved}: ${context}`);
    assert.ok(reserved - owed - waiting < 2000n, `reserve is not owed to anyone: ${reserved - owed - waiting}: ${context}`);
    assert.equal(shares + escrow, supply, `shares: ${context}`);
    // rounding may only leave dust of shares in escrow
    assert.ok(escrow + 1000n >= unclaimed + unpaid, `escrow ${escrow} < ${unclaimed + unpaid}: ${context}`);
    assert.ok(unpaid - pendingShares < 1000n && pendingShares - unpaid < 1000n, `pending shares: ${context}`);
    if ((await vault.read.status()) < Status.Closing) assert.equal(waiting, pendingAssets, `pending deposits: ${context}`);
  }

  const names = Object.keys(actions);
  const weighted = [...names, "settle", "settle", "settle", "processMore", "processMore", "failWithdrawal", "failWithdrawal", "deposit", "deposit", "redeem", "redeem"];
  const nextBlock = async () => (await e.client.getBlockNumber({ cacheTime: 0 })) + 1n;
  last = await worth();
  for (let i = 0; i < STEPS; i++) {
    const name = pick(weighted), block = await nextBlock();
    try {
      await actions[name]();
      succeeded[name] = (succeeded[name] ?? 0) + 1;
      history.push(`#${i} ${name}`);
    } catch (x: any) {
      // Reverts are part of the game (wrong time, cap, nothing pending), panics are not.
      if (/panic|division|overflow|underflow|InsufficientBalance|InsufficientAllowance/i.test(`${x.message}`))
        throw new Error(`seed ${seed} #${i} ${name}: ${x.message}\n${history.slice(-12).join("\n")}`);
      history.push(`#${i} ${name} reverted`);
    }
    await follow(name, block);
    await check(`step ${i} ${name}`);
  }

  // Wind down: flatten, close, everybody leaves with everything.
  const position = await e.nado.read.amounts([BTC, sub]);
  const [, , price] = await e.nado.read.markets([BTC]);
  pnl += -((BigInt(position) * price) / X18) + (BigInt(position) * price) / X18;
  let block = await nextBlock();
  await e.nado.write.trade([sub, BTC, -position, price]);
  await e.nado.write.processAll();
  if ((await vault.read.status()) === Status.Active) await vault.write.closeVault(e.trader);
  for (let i = 0; i < 12 && (await vault.read.status()) !== Status.Closed; i++) {
    await follow("winding down", block);
    block = await nextBlock();
    await e.settle(vault);
    if ((await vault.read.status()) === Status.Closed || (await e.usdt.read.balanceOf([vault.address])) - (await vault.read.reservedAssets()) >= nadoFee) continue;
    // The vault cannot pay Nado's fee, and `settle` does not take it from anybody: the keeper pays it with a retry
    await follow("winding down", block);
    block = await nextBlock();
    await e.networkHelpers.time.increase(HOUR);
    await e.nado.write.tick();
    try { await actions.retry(); } catch (x: any) { if (!/NothingToWithdraw/.test(x.message)) throw x; }
    await e.nado.write.processAll();
  }
  await follow("closed", block);
  assert.equal(await vault.read.status(), Status.Closed, `seed ${seed} did not close: ${violation}`);
  // Virtual shares own a sliver. It matters only if the vault was once nearly empty and then got a
  // donation: that money had no owner, and stays behind.
  const supplyAtEnd = await vault.read.totalSupply();
  const unowned = ((await vault.read.nav()) * 10n ** 12n) / (supplyAtEnd + 10n ** 12n);
  for (const w of everyone) {
    await vault.write.claim([A(w)]);
    const balance = await vault.read.balanceOf([A(w)]);
    if (balance > 0n) await vault.write.requestRedeem([balance], w);
    await vault.write.claim([A(w)]);
  }
  await check("end");
  if (supplyAtEnd > X18) assert.ok(unowned <= U, `virtual shares own ${unowned}, seed ${seed}`);

  // Conservation: what people took out is what they put in, plus profit and gifts, minus Nado's fees.
  let out = 0n;
  for (const w of users) out += (await e.usdt.read.balanceOf([A(w)])) - START;
  out += await e.usdt.read.balanceOf([A(e.treasury)]);
  const left = await e.usdt.read.balanceOf([vault.address]);
  const nadoLeft = (await e.nado.read.amounts([0, sub])) + (await e.nado.read.vQuotes([BTC, sub]));
  const lifted = out + left + nadoLeft / 10n ** 12n;
  donated += 1000n * U - (await e.usdt.read.balanceOf([A(e.keeper)]));
  const withdrawals = await e.client.getContractEvents({ address: vault.address, abi: vault.abi, eventName: "WithdrawalSubmitted", fromBlock: 0n });
  const fees = BigInt(withdrawals.length) * nadoFee + 2n * U; // plus linking and unlinking the setup key
  const error = lifted + fees - (pnl / 10n ** 12n + donated);
  assert.ok(error <= 10n && error >= -10n, `money appeared or vanished: ${error}, seed ${seed}`);
  assert.ok(left <= unowned + 2000n, `stuck in the vault: ${left}, seed ${seed}`);
  assert.ok(nadoLeft <= writtenOff * 10n ** 12n, `stuck on Nado: ${nadoLeft}, seed ${seed}`);
  return { succeeded };
}

describe(`random histories (${STEPS} steps each)`, () => {
  const totals: Record<string, number> = {};
  for (const seed of SEEDS)
    it(`seed ${seed}: solvent at every step, shares add up, no withdrawal fee reaches those who stay, money is conserved to the end`, async () => {
      const { succeeded } = await run(seed);
      for (const [k, v] of Object.entries(succeeded)) totals[k] = (totals[k] ?? 0) + v;
    });
  after(() => { if (process.env.TOTALS) console.log(JSON.stringify(totals)); });
  it("exercised every action", { skip: SEEDS.length < 5 }, () => {
    for (const name of ["deposit", "cancelDeposit", "redeem", "redeemLittle", "cancelRedeem", "claim", "transfer", "donate", "price", "trade", "settle", "publicSettle", "failWithdrawal", "retry", "autoExit",
      "scheduleRaise", "cancelRaise", "lowerFee", "charged", "raised", "raisedPastLaterExits", "feeCovered", "feeAboveTheCap", "feeWithoutLeavers", "tenthShrunk"])
      assert.ok((totals[name] ?? 0) > 0, `${name} never succeeded: ${JSON.stringify(totals)}`);
  });
});
