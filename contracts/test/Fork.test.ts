import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { network } from "hardhat";
import {
  concatHex, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, pad, parseAbi, parseAbiItem, parseAbiParameters,
  parseEventLogs, toHex, type Address, type Hex,
} from "viem";
import { deployPlatform } from "../scripts/lib/platform.js";
import { INK } from "../scripts/lib/addresses.js";
import { DAY, PRICE, reverts, Status, subaccountOf, U, X18 } from "./helpers/fixture.js";

/**
 * Runs the real, deployed Nado bytecode on a fork of Ink mainnet. Read and simulate only.
 * Set FORK=0 to skip (needs network access).
 *
 * What is simulated: USDT0 comes from impersonating a holder; sequencer batches go through the real
 * submitTransactionsChecked with one shim, which skips Nado's own threshold signature. User
 * signatures, health checks and the slow-mode queue are the deployed code.
 */
const SKIP = process.env.FORK === "0";
const SLOT = { verifier: 175, linkedSigners: 168n }; // Endpoint storage, confirmed below
const TX = { WithdrawCollateral: 2, SpotTick: 3, UpdatePrice: 4, ExecuteSlowMode: 8, PerpTick: 10, LinkSigner: 13, AddOrderSigner: 41 };
const BTC = 2;
const ZERO32 = pad("0x", { size: 32 });
const GAS = 16_000_000n;
const CENT = U / 100n;
const ACCOUNTS = Number(process.env.FORK_ACCOUNTS ?? 12); // each takes about 10 s to fetch

const abi = parseAbi([
  "function getLinkedSigner(bytes32) view returns (address)",
  "function isOrderSigner(bytes32,address) view returns (bool)",
  "function getSequencer() view returns (address)",
  "function getEndpointTx() view returns (address)",
  "function getOffchainExchange() view returns (address)",
  "function getSubaccountId(bytes32) view returns (uint64)",
  "function getNonce(address) view returns (uint64)",
  "function getTime() view returns (uint128)",
  "function nSubmissions() view returns (uint64)",
  "function getSlowModeTx(uint64) view returns ((uint64 executableAt,address sender,bytes tx),uint64,uint64)",
  "function submitTransactionsChecked(uint64,bytes[],bytes32,bytes32,uint8)",
  "function executeSlowModeTransaction()",
  "function depositCollateralWithReferral(bytes32,uint32,uint128,string)",
  "function getHealth(bytes32,uint8) returns (int128)",
  "function getEngineByType(uint8) view returns (address)",
  "function getQuote() view returns (address)",
  "function getSlowModeFee() view returns (uint256)",
  "function getProductIds() view returns (uint32[])",
  "function getRisk(uint32) returns ((int128 li,int128 si,int128 lm,int128 sm,int128 price))",
  "function updateBalance(uint32,bytes32,int128,int128)",
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
]);

describe("Ink mainnet fork", { skip: SKIP }, () => {
  let viem: any, h: any, client: any, w: any[], p: Awaited<ReturnType<typeof deployPlatform>>;
  let vault: any, sub: Hex, sequencer: any, alice: any, trader: any, keeper: any, relay: any, tradingKey: any, setupKey: any;
  let createGas = 0n;
  const read = (address: Address, functionName: string, args: any[] = []): Promise<any> => client.readContract({ address, abi, functionName, args } as any);
  const simulate = async (address: Address, functionName: string, args: any[] = []) =>
    (await client.simulateContract({ address, abi, functionName, args } as any)).result as any;
  const health = (s: Hex, type: number): Promise<bigint> => simulate(INK.clearinghouse, "getHealth", [s, type]);
  const now = async () => BigInt(await h.time.latest());

  async function impersonate(address: Address) {
    await h.impersonateAccount(address);
    await h.setBalance(address, 10n ** 20n);
    return viem.getWalletClient(address);
  }
  async function submit(transactions: Hex[]) {
    const idx = await read(INK.endpoint, "nSubmissions");
    return sequencer.writeContract({ address: INK.endpoint, abi, functionName: "submitTransactionsChecked", args: [idx, transactions, ZERO32, ZERO32, 0], gas: GAS });
  }
  const tick = async () => submit([concatHex([toHex(TX.SpotTick, { size: 1 }), encodeAbiParameters([{ type: "uint128" }], [(await now()) + 1n])])]);
  const queueLeft = async () => { const [, a, b] = await read(INK.endpoint, "getSlowModeTx", [0n]); return Number(b - a); };
  const drain = async () => { for (let n = await queueLeft(); n > 0; n--) await submit([toHex(TX.ExecuteSlowMode, { size: 1 })]); };
  const linkedSignerInStorage = async (s: Hex): Promise<Address> => {
    const slot = keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256"), [s, SLOT.linkedSigners]));
    const word = await client.getStorageAt({ address: INK.endpoint, slot });
    return getAddress(`0x${word.slice(26)}`);
  };
  const signerTx = async (kind: "AddOrderSigner" | "LinkSigner", wallet: any, signer: Address, nonce?: bigint) => {
    const message = { sender: sub, signer: pad(signer, { size: 32, dir: "right" }), nonce: nonce ?? (await read(INK.endpoint, "getNonce", [vault.address])) };
    const signature = await wallet.signTypedData({
      domain: { name: "Nado", version: "0.0.1", chainId: 57073, verifyingContract: INK.endpoint },
      types: { [kind]: [{ name: "sender", type: "bytes32" }, { name: "signer", type: "bytes32" }, { name: "nonce", type: "uint64" }] },
      primaryType: kind, message,
    });
    return concatHex([toHex(TX[kind], { size: 1 }), encodeAbiParameters(
      parseAbiParameters("((bytes32 sender,bytes32 signer,uint64 nonce) tx,bytes signature)"), [{ tx: message, signature }])]);
  };
  const settle = async () => {
    const [, end] = await vault.read.epochTimes();
    if ((await now()) < end) await h.time.increaseTo(end);
    await tick();
    const hash = await vault.write.settle({ account: keeper.account, gas: GAS });
    return client.waitForTransactionReceipt({ hash });
  };
  const near = (a: bigint, b: bigint, t: bigint, what = "") => assert.ok((a > b ? a - b : b - a) <= t, `${what} ${a} != ${b} (±${t})`);

  before(async () => {
    const connection = await network.create({ network: "inkFork", chainType: "op" });
    viem = connection.viem; h = connection.networkHelpers;
    client = await viem.getPublicClient();
    w = await viem.getWalletClients();
    [, trader, alice, keeper, relay, tradingKey, setupKey] = w;
    // Shim before anything else, so batches can be submitted
    const slot = toHex(SLOT.verifier, { size: 32 });
    const real = getAddress(`0x${(await client.getStorageAt({ address: INK.endpoint, slot })).slice(26)}`);
    const shim = await viem.deployContract("VerifierShim", [real]);
    await h.setStorageAt(INK.endpoint, slot, pad(shim.address, { size: 32 }));
    sequencer = await impersonate(await read(INK.endpoint, "getSequencer"));
    const holder = await impersonate(INK.clearinghouse);
    for (const x of [trader, alice, keeper])
      await holder.writeContract({ address: INK.usdt0, abi, functionName: "transfer", args: [x.account.address, 20_000n * U] });
    p = await deployPlatform(viem, {
      admin: w[0].account.address, endpoint: INK.endpoint, clearinghouse: INK.clearinghouse,
      relaySigner: relay.account.address, keepers: [keeper.account.address], minSeed: 100n * U, platformFeeBps: 1000,
    });
  });

  it("addresses, engines, fee and quote are as the spec says", async () => {
    assert.equal(await read(INK.clearinghouse, "getEngineByType", [0]), INK.spotEngine);
    assert.equal(await read(INK.clearinghouse, "getEngineByType", [1]), INK.perpEngine);
    assert.equal(await read(INK.clearinghouse, "getQuote"), INK.usdt0);
    assert.equal(await read(INK.clearinghouse, "getSlowModeFee"), 1n * U);
    assert.equal(await client.getChainId(), 57073);
  });

  it("CONTRADICTS THE SPEC: Endpoint has no getLinkedSigner; it exists only in the delegate's code", async () => {
    const s = pad("0x01", { size: 32 });
    await reverts(read(INK.endpoint, "getLinkedSigner", [s]));
    assert.equal(await read(INK.endpoint, "isOrderSigner", [s, INK.endpoint]), false);
    // callable on EndpointTx, but that contract's own storage is empty, so the answer is meaningless
    await read(await read(INK.endpoint, "getEndpointTx"), "getLinkedSigner", [s]);
  });

  it("getHealth emits, so it cannot be used in a view; our view reads give the same number on live accounts", async () => {
    const lib = p.nadoLib.address;
    const probe = await viem.deployContract("NavProbe", [INK.endpoint, INK.clearinghouse], { libraries: { "project/contracts/nado/NadoLib.sol:NadoLib": lib } });
    const { createPublicClient, http } = await import("viem");
    const remote = createPublicClient({ transport: http(process.env.INK_RPC_URL ?? "https://rpc-gel.inkonchain.com") });
    const head = await client.getBlockNumber();
    const spot = parseAbiItem("event SpotBalance(bytes32 indexed subaccount, uint32 indexed productId, int128 amount, int128 lastCumulativeMultiplierX18)");
    const seen = new Set<Hex>();
    for (let i = 1n; i <= 6n && seen.size < ACCOUNTS; i++)
      for (const l of await remote.getLogs({ address: INK.spotEngine, event: spot, fromBlock: head - 900n * i - 100n, toBlock: head - 900n * (i - 1n) - 100n }))
        if (BigInt(l.args.subaccount!) >> 96n > 0n && !l.args.subaccount!.endsWith("69736f")) seen.add(l.args.subaccount!);
    let withPositions = 0, compared = 0, worth = 0n;
    for (const s of [...seen].slice(0, ACCOUNTS)) {
      const viaView = await probe.read.viewEquity([s]);
      const { result: a } = await probe.simulate.account([s]);
      const pnl = await health(s, 2);
      assert.equal(viaView, a.equity, `view and getHealth differ for ${s}`);
      if (a.cross === a.equity) assert.equal(viaView, pnl > 0n ? pnl / 10n ** 12n : 0n);
      // NadoLib treats a haircut of up to 1 USDT0 as flat (its TOLERANCE)
      assert.equal(a.flat && a.cross === a.equity, pnl - (await health(s, 0)) <= X18 && a.cross === a.equity);
      if (!a.flat) withPositions++;
      worth += viaView; compared++;
    }
    console.log(`      compared ${compared} live accounts, ${withPositions} with positions, $${worth / U} in total`);
    assert.ok(compared === ACCOUNTS && withPositions >= 1);
  });

  it("vault setup works end to end, including the setup key's real signature", async () => {
    const deadline = (await now()) + 3600n;
    const keys = [tradingKey.account.address, setupKey.account.address] as const;
    const signature = await relay.signTypedData({
      domain: { name: "InkVaults", version: "1", chainId: 57073, verifyingContract: p.factory.address },
      types: { VaultApproval: [{ name: "trader", type: "address" }, { name: "tradingKey", type: "address" }, { name: "setupKey", type: "address" }, { name: "deadline", type: "uint256" }] },
      primaryType: "VaultApproval", message: { trader: trader.account.address, tradingKey: keys[0], setupKey: keys[1], deadline },
    });
    const params = { name: "Fork", symbol: "vFORK", metadataURI: "", performanceFeeBps: 2000, maxDrawdownBps: 5000, minTraderShareBps: 0, maxLeverageX100: 500, allMarkets: false, allowedProducts: [2, 4], isPrivate: false, seedAssets: 1005n * U };
    await trader.writeContract({ address: INK.usdt0, abi, functionName: "approve", args: [p.factory.address, 2n ** 200n] });
    const hash = await p.factory.write.createVault([params, ...keys, deadline, signature], { account: trader.account, gas: GAS });
    const receipt = await client.waitForTransactionReceipt({ hash });
    createGas = receipt.gasUsed;
    console.log(`      createVault gas: ${createGas}`);
    const [log]: any = parseEventLogs({ abi: p.factory.abi, logs: receipt.logs, eventName: "VaultCreated" });
    vault = await viem.getContractAt("TraderVault", log.args.vault);
    sub = subaccountOf(vault.address);
    assert.equal(await vault.read.nav(), 1004n * U);

    await drain();
    assert.equal(await vault.read.nadoInFlight(), false);
    assert.notEqual(await read(INK.endpoint, "getSubaccountId", [sub]), 0n);
    assert.equal(await linkedSignerInStorage(sub), getAddress(keys[1])); // also proves the storage slot
    near(await vault.read.nav(), 1004n * U, 3n); // Nado rounds the interest index

    await reverts(submit([await signerTx("AddOrderSigner", alice, keys[0])])); // not the linked signer
    await submit([await signerTx("AddOrderSigner", setupKey, keys[0])]);
    assert.equal(await read(INK.endpoint, "isOrderSigner", [sub, keys[0]]), true);
    await reverts(vault.write.activate({ gas: GAS }), "NotReady");
    await vault.write.finishSetup({ gas: GAS });
    await drain();
    assert.equal(await linkedSignerInStorage(sub), getAddress(`0x${"0".repeat(40)}`));
    await vault.write.activate({ gas: GAS });
    assert.equal(await vault.read.status(), Status.Active);
    assert.equal(await vault.read.sharePrice(), PRICE);
    near(await vault.read.nav(), 1003n * U, 3n);
  });

  it("after activation neither key can link signers, add signers or withdraw", async () => {
    for (const key of [setupKey, tradingKey]) {
      await reverts(submit([await signerTx("LinkSigner", key, alice.account.address)]));
      await reverts(submit([await signerTx("AddOrderSigner", key, alice.account.address)]));
      const nonce = await read(INK.endpoint, "getNonce", [vault.address]);
      const message = { sender: sub, productId: 0, amount: 100n * U, nonce };
      const signature = await key.signTypedData({
        domain: { name: "Nado", version: "0.0.1", chainId: 57073, verifyingContract: INK.endpoint },
        types: { WithdrawCollateral: [{ name: "sender", type: "bytes32" }, { name: "productId", type: "uint32" }, { name: "amount", type: "uint128" }, { name: "nonce", type: "uint64" }] },
        primaryType: "WithdrawCollateral", message,
      });
      await reverts(submit([concatHex([toHex(TX.WithdrawCollateral, { size: 1 }), encodeAbiParameters(
        parseAbiParameters("((bytes32 sender,uint32 productId,uint128 amount,uint64 nonce) tx,bytes signature)"), [{ tx: message, signature }])])]));
    }
    assert.equal(await read(INK.endpoint, "isOrderSigner", [sub, alice.account.address]), false);
  });

  it("deposit, open position, NAV with PnL and funding, partial redemption, silent failure and retry", async () => {
    await alice.writeContract({ address: INK.usdt0, abi, functionName: "approve", args: [vault.address, 2n ** 200n] });
    await vault.write.requestDeposit([1003n * U], { account: alice.account, gas: GAS });
    let r = await settle();
    console.log(`      settle gas, deposit into Nado: ${r.gasUsed}`);
    near(await vault.read.nav(), 2006n * U, CENT); // still counted while it is in the queue; plus an hour of interest
    await drain();
    near(await vault.read.nav(), 2006n * U, CENT);
    await vault.write.claim([alice.account.address]);
    near(await vault.read.balanceOf([alice.account.address]), 1003n * X18, X18 / 100n);

    // 3000 USD long BTC, written by the offchain exchange as a match would
    const exchange = await impersonate(await read(INK.endpoint, "getOffchainExchange"));
    const price: bigint = (await simulate(INK.perpEngine, "getRisk", [BTC])).price;
    const amount = (3000n * X18 * X18) / price;
    await exchange.writeContract({ address: INK.perpEngine, abi, functionName: "updateBalance", args: [BTC, sub, amount, -(amount * price) / X18], gas: GAS });
    near(await vault.read.nav(), 2006n * U, CENT);
    // +10% on the oracle
    await submit([concatHex([toHex(TX.UpdatePrice, { size: 1 }), encodeAbiParameters(parseAbiParameters("uint32,int128"), [BTC, (price * 11n) / 10n])])]);
    near(await vault.read.nav(), 2306n * U, CENT);
    // one day of funding at 1% on BTC, longs pay
    const perpTime = (await now()) + 1n;
    const ids: number[] = await read(INK.perpEngine, "getProductIds");
    const diffs = ids.map((id) => (id === BTC ? (price * 11n) / 1000n : 0n));
    const before = await vault.read.nav();
    await submit([concatHex([toHex(TX.PerpTick, { size: 1 }), encodeAbiParameters(parseAbiParameters("(uint128,int128[])"), [[perpTime, diffs]])])]);
    const afterFunding = await vault.read.nav();
    assert.ok(afterFunding < before, "funding must show up in NAV");
    assert.equal(afterFunding, (await health(sub, 2)) / 10n ** 12n + (await read(INK.usdt0, "balanceOf", [vault.address])) - (await vault.read.reservedAssets()));

    // redeem half of alice; drain margin behind the vault's back so that Nado drops the withdrawal
    await vault.write.requestRedeem([500n * X18], { account: alice.account, gas: GAS });
    r = await settle();
    console.log(`      settle gas, fee + withdrawal with an open position: ${r.gasUsed}`);
    // Nado has its 1 USDT0, and the price of nobody has moved: the leaver will give it back
    const [{ args: settled }]: any = parseEventLogs({ abi: vault.abi, logs: r.logs, eventName: "EpochSettled" });
    const fair: bigint = await vault.read.sharePrice(), same = async (what: string) => near(await vault.read.sharePrice(), fair, PRICE / 50_000n, what);
    near(fair, settled.sharePrice, 10n ** 16n, "asked for");
    assert.equal(await vault.read.receivable([2n ** 200n]), U);
    assert.equal(await vault.read.nadoInFlight(), true);
    const bigger = (100_000n * X18 * X18) / price;
    const px: bigint = (await simulate(INK.perpEngine, "getRisk", [BTC])).price;
    await exchange.writeContract({ address: INK.perpEngine, abi, functionName: "updateBalance", args: [BTC, sub, bigger, -(bigger * px) / X18], gas: GAS });
    const cash = await read(INK.usdt0, "balanceOf", [vault.address]);
    await drain();
    assert.equal(await vault.read.nadoInFlight(), false);
    assert.equal(await read(INK.usdt0, "balanceOf", [vault.address]), cash, "failure is silent: queue moved, no money");
    assert.ok((await vault.read.pendingRedeem([alice.account.address])) > 480n * X18);
    await same("dropped");
    await exchange.writeContract({ address: INK.perpEngine, abi, functionName: "updateBalance", args: [BTC, sub, -bigger, (bigger * px) / X18], gas: GAS });

    await h.time.increase(3600); // retries are limited to one an hour
    await tick();
    await vault.write.retryWithdrawal({ account: keeper.account, gas: GAS });
    assert.equal(await vault.read.receivable([2n ** 200n]), 2n * U);
    await same("asked for again");
    await drain();
    await same("arrived");
    assert.ok((await read(INK.usdt0, "balanceOf", [vault.address])) > cash, "money arrived");
    r = await settle();
    console.log(`      settle gas, paying a redemption: ${r.gasUsed}`);
    assert.equal(await vault.read.pendingRedeem([alice.account.address]), 0n);
    const [, owed] = await vault.read.claimable([alice.account.address]);
    near(owed, 500n * fair / 10n ** 18n - 2n * U, 5n * CENT, "her shares less two fees"); // and some hours of interest
    await same("paid");
    assert.equal(await vault.read.receivable([2n ** 200n]), 0n);
    await vault.write.claim([alice.account.address]);
    await exchange.writeContract({ address: INK.perpEngine, abi, functionName: "updateBalance", args: [BTC, sub, -amount, (amount * px) / X18], gas: GAS });
  });

  it("a stranger can add collateral to the vault's account: NAV rises at the donor's expense, nothing blocks", async () => {
    const before = await vault.read.nav();
    await keeper.writeContract({ address: INK.usdt0, abi, functionName: "approve", args: [INK.endpoint, 2n ** 200n] });
    const give = (assets: bigint) => keeper.writeContract({ address: INK.endpoint, abi, functionName: "depositCollateralWithReferral", args: [sub, 0, assets, "-1"], gas: GAS });
    await reverts(give(5n * U - 1n));
    await give(50n * U);
    assert.equal(await vault.read.nadoInFlight(), false);
    assert.equal(await vault.read.nav(), before);
    await drain();
    near(await vault.read.nav(), before + 50n * U, CENT);
  });

  it("without a sequencer: three days later anyone runs the queue, the vault closes and everybody is paid", async () => {
    await vault.write.requestRedeem([502n * X18], { account: alice.account, gas: GAS });
    const nav = await vault.read.nav();
    await h.time.increase(3 * DAY + 3600);
    await vault.write.settle({ account: alice.account, gas: GAS }); // public, no keeper
    assert.equal(await vault.read.status(), Status.Closing);
    await reverts(alice.writeContract({ address: INK.endpoint, abi, functionName: "executeSlowModeTransaction", gas: GAS }));
    await h.time.increase(3 * DAY);
    while (await vault.read.nadoInFlight())
      await alice.writeContract({ address: INK.endpoint, abi, functionName: "executeSlowModeTransaction", gas: GAS });
    await vault.write.settle({ account: alice.account, gas: GAS });
    assert.equal(await vault.read.status(), Status.Closed);
    const [, a] = await vault.read.claimable([alice.account.address]);
    await vault.write.claim([alice.account.address]);
    const shares = await vault.read.balanceOf([trader.account.address]);
    await vault.write.requestRedeem([shares], { account: trader.account, gas: GAS });
    const [, t] = await vault.read.claimable([trader.account.address]);
    await vault.write.claim([trader.account.address]);
    const platform = (BigInt(await vault.read.balanceOf([w[0].account.address])) * (await vault.read.sharePrice())) / 10n ** 36n;
    near(a + t + platform, nav, 3n * U);
  });

  it("contracts fit the bytecode limit with production settings", async () => {
    for (const a of [await p.factory.read.implementation(), p.factory.address, p.levels.address, p.boosts.address, p.nadoLib.address, p.redemptionQueue.address, p.vaultProfile.address]) {
      const code: Hex = await client.getCode({ address: a });
      assert.ok(code.length / 2 - 1 <= 24576);
    }
  });
});
