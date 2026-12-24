import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { network } from "hardhat";
import { createPublicClient, http, parseAbi, parseAbiItem, type Address, type Hex } from "viem";
import { INK } from "../scripts/lib/addresses.js";
import { deployPlatform } from "../scripts/lib/platform.js";
import { U, X18 } from "./helpers/fixture.js";
import { forkNado, GAS, nadoAbi } from "./helpers/fork.js";

const abi = parseAbi([
  "function getProductIds() view returns (uint32[])",
  "function getRisk(uint32) view returns ((int128 li,int128 si,int128 lm,int128 sm,int128 price))",
  "function getBalance(uint32,bytes32) view returns (int128)",
  "function owner() view returns (address)",
  "function addOrUpdateProduct(uint32,int128,int128,(int32 li,int32 si,int32 lm,int32 sm,int128 price))",
]);
const ACCOUNTS = Number(process.env.FORK_ACCOUNTS ?? 12);

/** Vaults for all markets on the deployed Nado bytecode, on a fork of Ink. Set FORK=0 to skip. */
describe("all markets on an Ink fork", { skip: process.env.FORK === "0" }, () => {
  let f: Awaited<ReturnType<typeof forkNado>>, p: any, vault: any, sub: Hex, exchange: any, engineOwner: any;
  let trader: any, alice: any, keeper: any, relay: any;
  const receipt = (hash: any) => f.client.waitForTransactionReceipt({ hash });
  const read = (address: Address, functionName: any, args: any[] = []): Promise<any> => f.client.readContract({ address, abi, functionName, args } as any);
  const risk = (id: number, engine: Address = INK.perpEngine) => read(engine, "getRisk", [id]);
  const listed = (): Promise<number[]> => read(INK.perpEngine, "getProductIds");

  before(async () => {
    f = await forkNado(await network.create({ network: "inkFork", chainType: "op" }));
    const w = await f.viem.getWalletClients();
    [, trader, alice, keeper, relay] = w;
    for (const x of [trader, alice]) await f.fund(x.account.address, 20_000n * U);
    p = await deployPlatform(f.viem, {
      admin: w[0].account.address, endpoint: INK.endpoint, clearinghouse: INK.clearinghouse,
      relaySigner: relay.account.address, keepers: [keeper.account.address], minSeed: 100n * U, platformFeeBps: 1000,
    });
    exchange = await f.impersonate(await f.read(INK.endpoint, "getOffchainExchange"));
    engineOwner = await f.impersonate(await read(INK.perpEngine, "owner"));
    ({ vault, sub } = await f.activeVault(p.factory, relay, trader, { allMarkets: true, allowedProducts: [], maxLeverageX100: 1000, seedAssets: 8_000n * U }));
  });

  /** A signed change of `usd` in each market, at its oracle price. */
  async function trade(ids: number[], usd: bigint) {
    for (const id of ids) {
      const { price } = await risk(id);
      const amount = (usd * X18 * X18) / price;
      await exchange.writeContract({ address: INK.perpEngine, abi: nadoAbi, functionName: "updateBalance", args: [id, sub, amount, -(amount * price) / X18], gas: GAS });
    }
  }
  async function closeAll() {
    for (const id of await listed()) {
      const amount: bigint = await read(INK.perpEngine, "getBalance", [id, sub]);
      if (amount === 0n) continue;
      const { price } = await risk(id);
      await exchange.writeContract({ address: INK.perpEngine, abi: nadoAbi, functionName: "updateBalance", args: [id, sub, -amount, (amount * price) / X18], gas: GAS });
    }
  }
  async function listUpTo(count: number) {
    const ids = await listed();
    const { li, si, lm, sm, price } = await risk(4);
    for (let id = ids[ids.length - 1] + 2, n = ids.length; n < count; id += 2, n++) {
      const g = (x: bigint) => Number(x / 10n ** 9n);
      await engineOwner.writeContract({ address: INK.perpEngine, abi, functionName: "addOrUpdateProduct", args: [id, 10n ** 15n, 10n ** 16n, { li: g(li), si: g(si), lm: g(lm), sm: g(sm), price }], gas: GAS });
    }
    assert.equal((await listed()).length, count);
  }
  const settle = async () => {
    const [, end] = await vault.read.epochTimes();
    await f.increaseTo(end);
    await f.tick();
    return (await receipt(await vault.write.settle({ account: keeper.account, gas: GAS }))).gasUsed as bigint;
  };

  it("knows every market of the live exchange; none has a haircut under 1%", async () => {
    const ids = await listed();
    assert.deepEqual(await vault.read.allowedProducts(), ids);
    let lowest = X18;
    for (const id of ids) {
      const { li, si } = await risk(id);
      for (const h of [X18 - li, si - X18]) if (h < lowest) lowest = h;
    }
    console.log(`      ${ids.length} perp markets, lowest initial haircut ${Number(lowest) / 1e16}%`);
    assert.ok(lowest >= X18 / 100n);
  });

  it("finds the whole exposure of live accounts", async () => {
    const probe = await f.viem.deployContract("NavProbe", [INK.endpoint, INK.clearinghouse], { libraries: { "project/contracts/nado/NadoLib.sol:NadoLib": p.nadoLib.address } });
    const remote = createPublicClient({ transport: http(process.env.INK_RPC_URL ?? "https://rpc-gel.inkonchain.com") });
    const head = await f.client.getBlockNumber();
    const event = parseAbiItem("event SpotBalance(bytes32 indexed subaccount, uint32 indexed productId, int128 amount, int128 lastCumulativeMultiplierX18)");
    const seen = new Set<Hex>();
    for (let i = 1n; i <= 6n && seen.size < ACCOUNTS * 3; i++)
      for (const l of await remote.getLogs({ address: INK.spotEngine, event, fromBlock: head - 900n * i - 100n, toBlock: head - 900n * (i - 1n) - 100n }))
        if (BigInt(l.args.subaccount!) >> 96n > 0n && !l.args.subaccount!.endsWith("69736f")) seen.add(l.args.subaccount!);
    let compared = 0, most = 0;
    for (const s of seen) {
      if (compared === ACCOUNTS) break;
      const { result: a } = await probe.simulate.account([s]);
      if (a.flat || a.initial < 10n * U) continue;
      let gross = 0n, open = 0;
      for (const engine of [INK.spotEngine, INK.perpEngine] as Address[])
        for (const id of (await read(engine, "getProductIds")) as number[]) {
          const amount: bigint = await read(engine, "getBalance", [id, s]);
          if (amount === 0n || (engine === INK.spotEngine && id === 0)) continue;
          const { price, li, si } = await risk(id, engine);
          if ((amount > 0n ? li : si) === X18) continue; // counts like cash
          gross += ((amount < 0n ? -amount : amount) * price) / X18; open++;
        }
      // the leverage at which about half of `cross` has to stay
      const lever = (gross * 200n) / (a.cross * 10n ** 12n) + 1n;
      const margin = ((gross / 10n ** 12n) * 100n) / lever;
      const free = (a.initial * 9n) / 10n, rest = a.cross > margin ? a.cross - margin : 0n;
      const { result } = await probe.simulate.withdrawable([s, lever]);
      const want = free < rest ? free : rest;
      assert.ok((result > want ? result - want : want - result) <= 1n + a.cross / 1_000_000n, `${s}: ${result} != ${want}`);
      compared++; most = Math.max(most, open);
    }
    console.log(`      ${compared} live accounts, up to ${most} positions each`);
    assert.ok(compared >= 1);
  });

  it("gas of a settlement that needs money from Nado, by markets listed and positions open", async () => {
    await alice.writeContract({ address: INK.usdt0, abi: nadoAbi, functionName: "approve", args: [vault.address, 2n ** 200n] });
    await vault.write.requestDeposit([8_000n * U], { account: alice.account, gas: GAS });
    await settle(); await f.drain();
    await vault.write.claim([alice.account.address]);
    const today = (await listed()).length;
    for (const count of [today, 100, 200, 300]) {
      if (count > today) await listUpTo(count);
      const ids = await listed();
      for (const [what, open] of [["one position, in the last market", ids.slice(-1)], ["a position in every market", ids]] as const) {
        if (count > 200 && open.length > 1) continue;
        await trade([...open], open.length > 1 ? 60n : 5_000n);
        await vault.write.requestRedeem([200n * X18], { account: alice.account, gas: GAS });
        const gas = await settle();
        assert.equal(await vault.read.nadoInFlight(), true, "a withdrawal is under way");
        console.log(`      ${count} markets, ${what}: settle ${gas}`);
        assert.ok(gas < 12_000_000n);
        await f.drain();
        await settle(); await f.drain();
        await closeAll();
        assert.equal(await vault.read.pendingRedeem([alice.account.address]), 0n);
        await vault.write.claim([alice.account.address]);
      }
    }
    assert.equal((await vault.read.allowedProducts()).length, 300);
    console.log(`      nav(), for eth_call, at 300 markets: ${await f.client.estimateContractGas({ address: vault.address, abi: vault.abi, functionName: "nav", account: alice.account.address } as any).catch(() => "too much")}`);
  });
});
