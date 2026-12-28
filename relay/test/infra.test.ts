import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  hashTypedData,
  multicall3Abi,
  parseAbi,
  parseTransaction,
  type Address,
  type Hex,
  type Log,
  toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { buildApp } from "../src/app.ts";
import {
  adminAbi,
  eventAbi,
  factoryAbi,
  InkChain,
  levelAbi,
  UnreadableVault,
  vaultAbi,
} from "../src/chain.ts";
import { loadConfig, MAINNET_PHRASE } from "../src/config.ts";
import { Db } from "../src/db.ts";
import { DatabaseSync } from "node:sqlite";
import { Indexer, type LogNode, type VaultFound } from "../src/indexer.ts";
import { KeyRing } from "../src/keys.ts";
import { log, neverLog, setLogSink } from "../src/log.ts";
import { signVaultApproval } from "../src/messages.ts";
import { min } from "../src/units.ts";

before(() => setLogSink(() => undefined));

const FACTORY = "0x1111111111111111111111111111111111111111" as Address,
  LM = "0x2222222222222222222222222222222222222222" as Address,
  V1 = "0x4444444444444444444444444444444444444444" as Address,
  T = "0x5555555555555555555555555555555555555555" as Address,
  EVIL = "0x6666666666666666666666666666666666666666" as Address;

const SECRET = "3f".repeat(16) + "a1".repeat(16);

const ev = (
  address: Address,
  block: number,
  logIndex: number,
  eventName: string,
  args: Record<string, unknown>,
): Log => {
  const item = eventAbi.find((e) => e.name === eventName)!,
    plain = item.inputs.filter((i) => !("indexed" in i && i.indexed));
  return {
    address,
    topics: encodeEventTopics({ abi: [item], eventName, args } as never),
    data: encodeAbiParameters(plain as never, plain.map((i) => args[i.name!]) as never),
    blockNumber: BigInt(block),
    logIndex,
    transactionHash: `0x${block.toString(16).padStart(64, "0")}`,
    blockHash: `0x${"0".repeat(64)}`,
    transactionIndex: 0,
    removed: false,
  } as Log;
};

const created = (block: number, vault = V1, from = FACTORY) =>
  ev(from, block, 0, "VaultCreated", { vault, trader: T, tradingKey: T, setupKey: LM });

function indexing(chain: Log[], o: { heads?: number[]; range?: number; max?: number; db?: Db } = {}) {
  const calls: [number, bigint, bigint][] = [],
    found: VaultFound[] = [],
    db = o.db ?? new Db(":memory:"),
    state = { down: [false, false], heads: o.heads ?? [5000, 5000] };
  const node = (n: number): LogNode => ({
    name: `n${n}`,
    logRange: o.range ?? 1000,
    head: async () => {
      if (state.down[n]) throw new Error("down");
      return BigInt(state.heads[n]!);
    },
    blockTime: async (b) => Math.floor(Date.now() / 1000) - 5000 + Number(b),
    logs: async (a, from, to) => {
      calls.push([n, from, to]);
      if (o.max && to - from + 1n > BigInt(o.max)) throw new Error("range too large");
      return chain.filter(
        (l) =>
          l.blockNumber! >= from &&
          l.blockNumber! <= to &&
          a.some((x) => x.toLowerCase() === l.address.toLowerCase()),
      );
    },
  });
  const ix = new Indexer({
    db,
    nodes: [node(0), node(1)],
    factory: FACTORY,
    levelManager: async () => LM,
    from: 100n,
    onVault: (v) => {
      found.push(v);
      db.addVault({
        address: v.address,
        trader: v.trader,
        tradingKey: v.tradingKey,
        setupKey: v.setupKey,
        keyIndex: 0,
        createdBlock: v.block,
        createdAt: v.time,
      });
    },
  });
  return { ix, db, calls, found, state };
}

const settled = (b: number, i = 1) =>
  ev(V1, b, i, "EpochSettled", { epoch: BigInt(b), nav: 7n, sharePrice: 10n ** 24n, feeShares: 0n });

describe("indexer", () => {
  it("a spare node that refuses is no fault while the index is fresh, and is one when it is not", async () => {
    for (const bad of [0, 1]) {
      const r = indexing([created(1500)]);
      await r.ix.sync();
      r.state.down[bad] = true;
      r.db.setKv("indexed_time", String(Math.floor(Date.now() / 1000) - 10));
      await r.ix.sync();
      assert.equal(r.ix.lastError, null);
      r.db.setKv("indexed_time", String(Math.floor(Date.now() / 1000) - 600));
      await assert.rejects(r.ix.sync());
      assert.equal(r.ix.lastError, "down");
      r.state.heads[1 - bad] = 5200;
      await r.ix.sync().catch(() => undefined);
      assert.equal(r.ix.cursor(), 5195n, "new blocks still come from the node that works");
      r.state.down[bad] = false;
      r.state.heads[bad] = 5200;
      await r.ix.sync();
      assert.equal(r.ix.lastError, null);
    }
  });
  it("walks in chunks, finds vaults and events of the block they were born in", async () => {
    const r = indexing([
      created(1500),
      ev(V1, 1500, 3, "StatusChanged", { status: 0 }),
      settled(1700),
      settled(4000),
    ]);
    await r.ix.sync();
    assert.equal(r.ix.cursor(), 4995n);
    assert.equal(r.found.length, 1);
    assert.deepEqual(
      r.db.events({ vault: V1, limit: 9, asc: true }).map((e) => e.name),
      ["VaultCreated", "StatusChanged", "EpochSettled", "EpochSettled"],
    );
    assert.ok(r.calls.every(([, a, b]) => b - a < 1000n));
    assert.equal(r.db.events({ vault: V1, names: ["StatusChanged"], limit: 1 })[0]!.args.status, "Setup");
  });
  it("resumes where it stopped and stores nothing twice", async () => {
    const chain = [created(1500), settled(1700)],
      a = indexing(chain);
    await a.ix.sync();
    const n = a.calls.length;
    a.state.heads = [6000, 6000];
    chain.push(settled(5500));
    await a.ix.sync();
    assert.equal(a.calls[n]![1], 4996n);
    assert.equal(a.db.events({ vault: V1, names: ["EpochSettled"], limit: 9 }).length, 2);
  });
  it("falls over to the second node, and reports when both are down", async () => {
    const r = indexing([created(1500)]);
    r.state.down = [true, false];
    await r.ix.sync();
    assert.equal(r.found.length, 1);
    assert.ok(r.calls.every(([n]) => n === 1));
    const b = indexing([]);
    b.state.down = [true, true];
    await assert.rejects(b.ix.sync());
    assert.ok(b.ix.lastError);
    assert.equal(b.ix.cursor(), 99n);
  });
  it("a node that is behind cannot make events look absent", async () => {
    const r = indexing([created(1500), settled(3000)], { heads: [2000, 5000] });
    await r.ix.sync();
    assert.equal(r.ix.cursor(), 4995n);
    assert.equal(r.db.events({ vault: V1, names: ["EpochSettled"], limit: 9 }).length, 1);
  });
  it("splits ranges a node refuses", async () => {
    const r = indexing([created(1500)], { max: 300 });
    await r.ix.sync();
    assert.equal(r.found.length, 1);
    assert.equal(r.ix.cursor(), 4995n);
  });
  it("stays behind the head by a few blocks", async () => {
    const r = indexing([created(4998)]);
    await r.ix.sync();
    assert.equal(r.found.length, 0);
  });
  it("ignores look-alike events of other contracts", async () => {
    const r = indexing([
      created(1500),
      created(1600, EVIL, V1),
      ev(V1, 1700, 0, "TokenChanged", { token: EVIL, prices: [1n] }),
      settled(1800),
      ev(FACTORY, 1900, 0, "StatusChanged", { status: 3 }),
    ]);
    await r.ix.sync();
    assert.deepEqual(
      r.found.map((f) => f.address),
      [V1],
    );
    assert.deepEqual(
      r.db.events({ limit: 99, asc: true }).map((e) => e.name),
      ["VaultCreated", "EpochSettled"],
    );
  });
  it("level events above 1M and token changes are plain history", async () => {
    const r = indexing([
      ev(LM, 1500, 0, "LevelAdded", { level: 9, cap: 5_000_000n * 10n ** 6n, price: 1n }),
      ev(LM, 1501, 0, "TokenChanged", { token: EVIL, prices: [1n, 2n] }),
    ]);
    await r.ix.sync();
    assert.equal(r.db.events({ names: ["LevelAdded", "TokenChanged"], limit: 9 }).length, 2);
  });
});

describe("InkChain against a JSON-RPC node", () => {
  let srv: Server,
    url = "";
  const sentRaw: Hex[] = [];
  let mined = false,
    revert = false,
    gasNeeded = 100_000,
    gasError: string | null = null,
    noValue = false,
    revertData = "0x",
    owner: Address = EVIL,
    calls = 0;
  const ADMIN = "0x7777777777777777777777777777777777777777" as Address,
    QUOTE = "0x8888888888888888888888888888888888888888" as Address,
    abi = [
      ...vaultAbi,
      ...factoryAbi,
      ...levelAbi,
      ...adminAbi,
      ...parseAbi([
        "function balanceOf(address) view returns (uint256)",
        "function allowance(address,address) view returns (uint256)",
        "function approve(address,uint256) returns (bool)",
        "function getSlowModeFee() view returns (uint256)",
      ]),
    ];
  const cfg = {
    trader: T,
    tradingKey: LM,
    performanceFeeBps: 1,
    maxDrawdownBps: 3000,
    minTraderShareBps: 0,
    maxLeverageX100: 300,
    isPrivate: false,
    allMarkets: false,
    depositsPaused: false,
    name: "n",
    symbol: "s",
    metadataURI: "",
  };
  const values: Record<string, unknown> = {
    levelManager: LM,
    admin: ADMIN,
    quote: QUOTE,
    relaySigner: T,
    config: cfg,
    allowedProducts: [2],
    status: 1,
    subaccount: `0x${"ab".repeat(32)}`,
    nav: 50n,
    sharePrice: 60n,
    highWaterMark: 70n,
    capacity: [80n, 90n],
    totalPending: [1n, 2n],
    nadoInFlight: false,
    levelOf: 7,
    epochTimes: [11n, 12n, 13n],
    oldestRedemption: [1n, 5n, 3n],
    reservedAssets: 30n,
    receivable: 2_000_000n,
    balanceOf: 100n,
    isKeeper: true,
    currentEpoch: 9n,
    claimable: [25n, 3n],
    clearinghouse: EVIL,
    getSlowModeFee: 1_000_000n,
    feeOf: [1, 500, 99n],
    pendingRedeem: 6n,
    pendingDeposit: 8n,
    allowance: 4n,
    approve: true,
  };
  let rawConfig: Hex | null = null;
  const answer = (data: Hex): Hex => {
    const f = decodeFunctionData({ abi, data });
    if (f.functionName === "config" && rawConfig) return rawConfig;
    // As in the contract: never more than a tenth of what the shares are worth at the balances it is told.
    if (f.functionName === "receivable")
      return encodeFunctionResult({
        abi,
        functionName: "receivable",
        result: min(values.receivable as bigint, (f.args![0] as bigint) / 10n),
      } as never);
    return encodeFunctionResult({
      abi,
      functionName: f.functionName,
      result: f.functionName === "owner" ? owner : values[f.functionName],
    } as never);
  };
  before(async () => {
    srv = createServer(async (q, r) => {
      let s = "";
      for await (const c of q) s += c;
      const one = (m: { id: number; method: string; params: never[] }): unknown => {
        const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
        calls++;
        switch (m.method) {
          case "eth_chainId":
            return ok("0xdef1");
          case "eth_blockNumber":
            return ok("0x64");
          case "eth_getTransactionCount":
            return ok(mined ? "0x1" : "0x0");
          case "eth_getBalance":
            return ok("0x5");
          case "eth_estimateGas":
            if (gasError) return { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: gasError } };
            return ok(toHex(gasNeeded));
          case "eth_maxPriorityFeePerGas":
            return ok("0x1");
          case "eth_getBlockByNumber":
            return ok({
              number: "0x64",
              baseFeePerGas: "0x64",
              timestamp: "0x1",
              hash: `0x${"1".repeat(64)}`,
              transactions: [],
              gasLimit: "0x1",
              gasUsed: "0x0",
              size: "0x1",
              nonce: null,
              difficulty: "0x0",
            });
          case "eth_sendRawTransaction":
            sentRaw.push(m.params[0]!);
            return ok(`0x${"2".repeat(64)}`);
          case "eth_getTransactionReceipt":
            return ok(
              mined
                ? {
                    transactionHash: m.params[0],
                    status: "0x1",
                    blockNumber: "0x64",
                    blockHash: `0x${"1".repeat(64)}`,
                    logs: [],
                    gasUsed: "0x1",
                    cumulativeGasUsed: "0x1",
                    effectiveGasPrice: "0x1",
                    type: "0x2",
                    transactionIndex: "0x0",
                    from: T,
                    to: V1,
                    contractAddress: null,
                    logsBloom: "0x",
                  }
                : null,
            );
          case "eth_call": {
            const { data } = m.params[0] as unknown as { data: Hex };
            if (data.startsWith("0x82ad56cb")) {
              const d = decodeFunctionData({ abi: multicall3Abi, data });
              return ok(
                encodeFunctionResult({
                  abi: multicall3Abi,
                  functionName: "aggregate3",
                  result: (d.args![0] as unknown as { callData: Hex }[]).map((c) =>
                    noValue &&
                    ["nav", "sharePrice"].includes(decodeFunctionData({ abi, data: c.callData }).functionName)
                      ? { success: false, returnData: "0x" as Hex }
                      : { success: true, returnData: answer(c.callData) },
                  ),
                } as never),
              );
            }
            if (decodeFunctionData({ abi, data }).functionName === "settle")
              return revert
                ? {
                    jsonrpc: "2.0",
                    id: m.id,
                    error: { code: 3, message: "execution reverted: not yet", data: revertData },
                  }
                : ok("0x");
            return ok(answer(data));
          }
        }
        return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: m.method } };
      };
      const j = JSON.parse(s);
      r.setHeader("content-type", "application/json");
      r.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j)));
    });
    await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  const ink = (dryRun: boolean, rpcUrls = [url]) => {
    const db = new Db(":memory:");
    return {
      db,
      c: new InkChain({
        chainId: 57073,
        rpcUrls,
        factory: FACTORY,
        keeper: privateKeyToAccount(generatePrivateKey()),
        db,
        dryRun,
      }),
    };
  };
  it("reads a full vault snapshot; levels are not limited to a list", async () => {
    const s = await ink(true).c.snapshot(V1);
    assert.equal(s.status, "Active");
    assert.equal(s.level, 7);
    assert.equal(s.cash, 70n);
    assert.equal(s.receivable, 2_000_000n);
    assert.equal(s.cutoffSec, 11);
    assert.equal(s.queuedShares, 5n);
    assert.equal(s.cap, 80n);
    assert.equal(s.pendingRedeemShares, 2n);
    assert.equal(s.currentEpoch, 9);
  });
  it("the vault's markets: a list is a list, `all` is only a mark beside it, and an old or unreadable vault is an error, never `all`", async () => {
    const was = { config: values.config, list: values.allowedProducts },
      read = async () => {
        const s = await ink(true).c.snapshot(V1);
        return [s.allMarkets, s.allowedProducts];
      };
    try {
      assert.deepEqual(await read(), [false, [2]]);
      values.config = { ...cfg, allMarkets: true };
      values.allowedProducts = [2, 4, 9];
      assert.deepEqual(await read(), [true, [2, 4, 9]]);
      values.allowedProducts = [];
      assert.deepEqual(await read(), [true, []]);
      const old = parseAbi([
        "struct C { address trader; address tradingKey; uint16 a; uint16 b; uint16 c; uint32 d; bool isPrivate; bool depositsPaused; string name; string symbol; string metadataURI; }",
        "function config() view returns (C)",
      ]);
      for (const raw of [
        encodeFunctionResult({
          abi: old,
          functionName: "config",
          result: { ...cfg, a: 1, b: 2000, c: 0, d: 300 },
        }),
        "0x" as Hex,
      ]) {
        rawConfig = raw;
        await assert.rejects(read(), /could not be read/);
      }
    } finally {
      rawConfig = null;
      values.config = was.config;
      values.allowedProducts = was.list;
    }
  });
  it("share balances of many accounts are one request and include unclaimed deposits; a dead RPC is an error, not zero", async () => {
    const { c } = ink(true),
      many = Array.from({ length: 200 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}` as Address),
      before = calls;
    assert.deepEqual(
      await c.shareBalances(V1, many),
      many.map(() => 125n),
    );
    assert.ok(calls - before <= 2, `${calls - before} requests`);
    await assert.rejects(ink(true, ["http://127.0.0.1:9"]).c.shareBalances(V1, many));
  });
  it("reads the fee, the keeper's USDT0 and its allowance", async () =>
    assert.deepEqual(await ink(true).c.feeFunds(V1), { fee: 1_000_000n, balance: 100n, allowance: 4n }));
  it("a fee approval goes to USDT0, for the vault and the exact amount", async () => {
    const { c } = ink(false);
    mined = true;
    const n = sentRaw.length;
    assert.ok(await c.send(V1, { fn: "approveFee", amount: 1_000_000n }));
    mined = false;
    const tx = parseTransaction(sentRaw[n]!);
    assert.equal(tx.to?.toLowerCase(), QUOTE);
    sentRaw.length = n;
    assert.deepEqual(decodeFunctionData({ abi, data: tx.data! }), {
      functionName: "approve",
      args: [V1, 1_000_000n],
    });
  });
  it("the gas limit follows the estimate: a settlement with positions in 84 or 200 markets fits", async () => {
    const n = sentRaw.length;
    mined = true;
    for (const need of [300_000, 5_400_000, 10_900_000]) {
      gasNeeded = need;
      assert.ok(await ink(false).c.send(V1, { fn: "settle" }));
      assert.equal(parseTransaction(sentRaw.at(-1)!).gas, (BigInt(need) * 13n) / 10n);
    }
    mined = false;
    gasNeeded = 100_000;
    sentRaw.length = n;
  });
  it("no transaction asks for more gas than Ink allows; one that needs more is not sent, is told once, and waits", async () => {
    const n = sentRaw.length,
      MAX = 16_777_216n;
    mined = true;
    try {
      for (const need of [13_000_000, 16_777_216]) {
        gasNeeded = need;
        assert.ok(await ink(false).c.send(V1, { fn: "settle" }));
        assert.equal(parseTransaction(sentRaw.at(-1)!).gas, MAX);
      }
      for (const tooMuch of [
        () => {
          gasNeeded = 16_777_217;
        },
        () => {
          gasError = "gas required exceeds allowance (16777216)";
        },
      ]) {
        tooMuch();
        const { c, db } = ink(false),
          before = sentRaw.length;
        assert.equal(await c.send(V1, { fn: "settle" }), null);
        assert.equal(sentRaw.length, before);
        assert.equal(db.all("SELECT * FROM txs").length, 0);
        assert.deepEqual(
          db.alerts(V1, 9).map((a) => a.code),
          ["GAS_TOO_HIGH"],
        );
        const asked = calls;
        assert.equal(await c.simulate(V1, { fn: "settle" }), "GasTooHigh");
        assert.equal(await c.send(V1, { fn: "settle" }), null);
        assert.equal(calls, asked, "nothing is asked again meanwhile");
        assert.equal(db.alerts(V1, 9).length, 1);
        assert.equal(await c.refused(V1, { fn: "settle" }), true);
        assert.equal(await c.simulate(V1, { fn: "triggerAutoExit", account: T }), null, "other calls go on");
      }
    } finally {
      mined = false;
      gasNeeded = 100_000;
      gasError = null;
      sentRaw.length = n;
    }
  });
  it("whether a call is refused: a revert is an answer, a network error is none, and two hosts must agree", async () => {
    const { c } = ink(true);
    assert.equal(await c.refused(V1, { fn: "settle" }), false);
    revert = true;
    assert.equal(await c.refused(V1, { fn: "settle" }), true);
    await assert.rejects(ink(true, [url, "http://127.0.0.1:9"]).c.refused(V1, { fn: "settle" }));
    await assert.rejects(ink(true, ["http://127.0.0.1:9"]).c.refused(V1, { fn: "settle" }));
    revert = false;
  });
  it("a vault whose value cannot be computed is told apart from an RPC that does not answer", async () => {
    noValue = true;
    try {
      await assert.rejects(ink(true).c.snapshot(V1), (e: unknown) => {
        assert.ok(e instanceof UnreadableVault);
        assert.match(e.message, /nav.*could not be read/);
        assert.equal(e.known.status, "Active");
        assert.equal(e.known.pendingRedeemShares, 2n);
        assert.equal(e.known.currentEpoch, 9);
        return true;
      });
    } finally {
      noValue = false;
    }
    await assert.rejects(
      ink(true, ["http://127.0.0.1:9"]).c.snapshot(V1),
      (e: unknown) => !(e instanceof UnreadableVault),
    );
  });
  it("names the vault's own errors", async () => {
    revert = true;
    revertData = encodeErrorResult({ abi: parseAbi(["error NotReady()"]) });
    assert.equal(await ink(true).c.simulate(V1, { fn: "settle" }), "NotReady");
    revert = false;
    revertData = "0x";
  });
  it("the owner is read every time", async () => {
    const { c } = ink(true);
    assert.equal(await c.owner(), EVIL);
    owner = T;
    assert.equal(await c.owner(), T);
  });
  it("a dead first RPC does not matter", async () =>
    assert.equal((await ink(true, ["http://127.0.0.1:9", url]).c.snapshot(V1)).nav, 50n));
  it("simulation tells a revert from an unreachable chain", async () => {
    const { c } = ink(true);
    assert.equal(await c.simulate(V1, { fn: "settle" }), null);
    revert = true;
    assert.match((await c.simulate(V1, { fn: "settle" }))!, /reverted/);
    revert = false;
    await assert.rejects(ink(true, ["http://127.0.0.1:9"]).c.simulate(V1, { fn: "settle" }));
  });
  it("DRY_RUN never sends a transaction", async () => {
    assert.equal(await ink(true).c.send(V1, { fn: "settle" }), null);
    assert.equal(sentRaw.length, 0);
  });
  it("one transaction at a time; a pending one is not doubled", async () => {
    const { c, db } = ink(false);
    mined = true;
    assert.ok(await c.send(V1, { fn: "settle" }));
    assert.equal(sentRaw.length, 1);
    assert.equal(db.all("SELECT status FROM txs")[0]!.status, "success");
    mined = false;
    db.run("UPDATE txs SET status='pending'");
    assert.equal(await c.send(V1, { fn: "settle" }), null);
    assert.equal(db.all("SELECT * FROM txs").length, 1);
    assert.equal(sentRaw[1], sentRaw[0]);
  });
});

describe("what one lying RPC can do", () => {
  type Node = { owner?: Address; code?: Hex; valid?: boolean; down?: boolean };
  const ADMIN = "0x7777777777777777777777777777777777777777" as Address,
    MAGIC = `0x1626ba7e${"0".repeat(56)}`,
    word = (a: string) => `0x${a.slice(2).padStart(64, "0")}`,
    servers: Server[] = [];
  let asked: string[] = [];
  after(() => {
    for (const s of servers) {
      s.closeAllConnections();
      s.close();
    }
  });
  const node = async (n: Node): Promise<string> => {
    const srv = createServer(async (q, r) => {
      let s = "";
      for await (const c of q) s += c;
      if (n.down) {
        r.statusCode = 500;
        return void r.end("{}");
      }
      const m = JSON.parse(s) as { id: number; method: string; params: { to: string; data: string }[] },
        call = m.params[0]!;
      asked.push(m.method);
      const result =
        m.method === "eth_getCode"
          ? (n.code ?? "0x")
          : call.to === FACTORY
            ? word(ADMIN)
            : call.to === ADMIN
              ? word(n.owner ?? T)
              : n.valid
                ? MAGIC
                : `0x${"f".repeat(64)}`;
      r.setHeader("content-type", "application/json");
      r.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    });
    servers.push(srv);
    await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
    return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  };
  const chain = async (...n: Node[]) =>
    new InkChain({
      chainId: 57073,
      rpcUrls: await Promise.all(n.map(node)),
      factory: FACTORY,
      keeper: privateKeyToAccount(generatePrivateKey()),
      db: new Db(":memory:"),
      dryRun: true,
    });
  const H = `0x${"1".repeat(64)}` as Hex,
    wallet: Node = { code: "0x60" };
  it("it cannot name another owner, in any position; a dead one does not matter", async () => {
    for (const n of [
      [{ owner: EVIL }, {}, {}],
      [{}, { owner: EVIL }, {}],
      [{}, {}, { owner: EVIL }],
      [{ down: true }, {}, {}],
    ])
      assert.equal(await (await chain(...n)).owner(), T);
    await assert.rejects((await chain({ owner: EVIL }, {}, { down: true })).owner(), /do not agree/);
    await assert.rejects((await chain({ down: true }, { down: true }, {})).owner());
  });
  it("it cannot approve a signature for a contract wallet, nor invent code for an ordinary one", async () => {
    assert.equal(
      await (await chain({ ...wallet, valid: true }, wallet, wallet)).verify(EVIL, H, "0x00"),
      false,
    );
    assert.equal(await (await chain({ ...wallet, valid: true }, {}, {})).verify(EVIL, H, "0x00"), false);
    await assert.rejects(
      (await chain({ ...wallet, valid: true }, wallet, { down: true })).verify(EVIL, H, "0x00"),
    );
    const ok = { ...wallet, valid: true };
    assert.equal(await (await chain(ok, ok, wallet)).verify(EVIL, H, "0x00"), true);
  });
  it("an address without code is never asked for a contract signature", async () => {
    const c = await chain({ valid: true }, { valid: true }, { valid: true });
    await new Promise((z) => setTimeout(z, 200));
    asked = [];
    assert.equal(await c.verify(EVIL, H, "0x00"), false);
    assert.ok(asked.length > 0 && asked.every((m) => m === "eth_getCode"));
  });
  it("live trading on mainnet needs two RPC hosts", () => {
    const env = {
      RELAY_MASTER_SECRET: SECRET,
      FACTORY_ADDRESS: FACTORY,
      FACTORY_DEPLOY_BLOCK: "1",
      DRY_RUN: "false",
      CONFIRM_MAINNET: MAINNET_PHRASE,
    };
    assert.throws(
      () => loadConfig({ ...env, RPC_URLS: "https://a.example/1,https://a.example/2" }),
      /two different hosts/,
    );
    loadConfig({ ...env, RPC_URLS: "https://a.example,https://b.example" });
    loadConfig(env);
  });
});

describe("a database of the first version", () => {
  it("is upgraded in place: positions are rebuilt from the fills, nothing is lost", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-")),
      path = join(dir, "old.db"),
      old = new DatabaseSync(path),
      n = "NOT NULL";
    old.exec(`CREATE TABLE vaults (address TEXT PRIMARY KEY, trader TEXT ${n}, trading_key TEXT ${n} UNIQUE, setup_key TEXT ${n}, key_index INTEGER ${n}, created_block INTEGER ${n}, created_at INTEGER ${n}, status TEXT ${n} DEFAULT 'Setup', setup_step TEXT ${n} DEFAULT 'awaiting_deposit', setup_detail TEXT, admin_halt INTEGER ${n} DEFAULT 0, unwind INTEGER ${n} DEFAULT 0, cp_flag INTEGER ${n} DEFAULT 0, foreign_flag INTEGER ${n} DEFAULT 0, flags_cleared_at INTEGER ${n} DEFAULT 0, last_error TEXT);
      CREATE TABLE fills (vault TEXT ${n}, idx INTEGER ${n}, digest TEXT ${n}, counterparty TEXT ${n}, product_id INTEGER ${n}, time INTEGER ${n}, base TEXT ${n}, quote TEXT ${n}, fee TEXT ${n}, notional TEXT ${n}, cost TEXT ${n}, is_taker INTEGER ${n}, PRIMARY KEY (vault, idx, digest));
      CREATE TABLE prices (product_id INTEGER ${n}, ms INTEGER ${n}, oracle TEXT ${n}, PRIMARY KEY (product_id, ms)) WITHOUT ROWID;
      INSERT INTO vaults (address,trader,trading_key,setup_key,key_index,created_block,created_at,cp_flag) VALUES ('${V1}','${T}','${LM}','${EVIL}',0,1,1,1);
      INSERT INTO prices VALUES (2, 5, '7'); INSERT INTO fills VALUES ('${V1}',1,'0xa','',2,1,'10','-10','0','10','3',1),('${V1}',2,'0xb','',2,2,'-4','4','0','4','1',1);`);
    old.close();
    for (let i = 0; i < 2; i++) {
      const db = new Db(path);
      assert.deepEqual([...db.positions(V1)], [[2, 6n]]);
      assert.equal(db.vault(V1)!.cpFlag, true);
      assert.equal(db.vault(V1)!.widenAt, 0);
      assert.deepEqual(db.prices(2, 0, 9), [{ ms: 5, oracle: 7n, mid: null }]);
      assert.equal(db.fillsSince(V1, 0).length, 2);
      db.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("configuration, keys, logs", () => {
  const env = { RELAY_MASTER_SECRET: SECRET, FACTORY_ADDRESS: FACTORY, FACTORY_DEPLOY_BLOCK: "1" };
  it("is a dry run unless told otherwise, and live mainnet needs a second switch", () => {
    assert.equal(loadConfig(env).dryRun, true);
    assert.throws(() => loadConfig({ ...env, DRY_RUN: "false" }), /CONFIRM_MAINNET/);
    assert.throws(() => loadConfig({ ...env, DRY_RUN: "flase" }), /must be true or false/);
    assert.equal(loadConfig({ ...env, DRY_RUN: "false", CHAIN_ID: "763373" }).dryRun, false);
  });
  it("keeper spending has small defaults and can be switched off", () => {
    const c = loadConfig(env);
    assert.deepEqual(
      [c.keeperFeeDailyCap, c.keeperFeeVaultDailyCap, c.autoExitMinAssets],
      [10_000_000n, 3_000_000n, 1_000_000n],
    );
    assert.equal(loadConfig({ ...env, KEEPER_FEE_DAILY_CAP_USDT0: "0" }).keeperFeeDailyCap, 0n);
    assert.throws(() => loadConfig({ ...env, KEEPER_FEE_DAILY_CAP_USDT0: "-1" }));
  });
  it("refuses missing or malformed settings without printing the secret", () => {
    for (const bad of [
      { RELAY_MASTER_SECRET: "" },
      { FACTORY_ADDRESS: "0x1" },
      { FACTORY_DEPLOY_BLOCK: "x" },
      { CHAIN_ID: "1" },
      { PORT: "99999" },
      { BUILDER_FEE_RATE: "5" },
      { RISK_LIMITS_JSON: '{"nope":1}' },
    ])
      assert.throws(
        () => loadConfig({ ...env, ...bad }),
        (e) => !String(e).includes(SECRET),
      );
    assert.throws(() => new KeyRing("ab"));
  });
  it("keys differ per vault, role, chain and factory, and are stable", () => {
    const k = new KeyRing(SECRET),
      all = [
        k.trading(57073, FACTORY, T, 0),
        k.trading(57073, FACTORY, T, 1),
        k.trading(57073, FACTORY, V1, 0),
        k.trading(763373, FACTORY, T, 0),
        k.trading(57073, LM, T, 0),
        k.setup(57073, FACTORY, T, 0),
        k.approver(),
        k.keeper(),
      ].map((a) => a.address);
    assert.equal(new Set(all).size, all.length);
    assert.equal(new KeyRing(SECRET).trading(57073, FACTORY, T, 0).address, all[0]);
  });
  it("logs hide secrets, private keys and signatures", () => {
    const out: string[] = [];
    setLogSink((l) => out.push(l));
    neverLog(SECRET);
    const pk = generatePrivateKey();
    log.info("x", {
      a: SECRET,
      privateKey: pk,
      nested: { signature: "0x" + "ab".repeat(65) },
      e: `bad 0x${SECRET}`,
    });
    setLogSink(() => undefined);
    const s = out.join();
    assert.ok(
      s.length > 0 && !s.includes(SECRET) && !s.includes(pk.slice(2)) && !s.includes("ab".repeat(65)),
    );
  });
  it("vault approval matches the type and domain in VaultFactory.sol", async () => {
    const sol = readFileSync(new URL("../../contracts/contracts/VaultFactory.sol", import.meta.url), "utf8");
    assert.ok(
      sol.includes("VaultApproval(address trader,address tradingKey,address setupKey,uint256 deadline)") &&
        sol.includes('EIP712("InkVaults", "1")'),
    );
    const a = new KeyRing(SECRET).approver(),
      m = { trader: T, tradingKey: LM, setupKey: V1, deadline: 9n };
    const types = {
      VaultApproval: ["trader", "tradingKey", "setupKey"]
        .map((name) => ({ name, type: "address" }))
        .concat({ name: "deadline", type: "uint256" }),
    };
    assert.equal(
      await signVaultApproval(a, 57073, FACTORY, m),
      await a.sign({
        hash: hashTypedData({
          domain: { name: "InkVaults", version: "1", chainId: 57073, verifyingContract: FACTORY },
          types,
          primaryType: "VaultApproval",
          message: m,
        }),
      }),
    );
  });
  it(
    "our ABI agrees with the compiled contracts",
    { skip: !existsSync(new URL("../../contracts/artifacts/contracts", import.meta.url)) },
    () => {
      const art = (p: string) => {
        const a = JSON.parse(
          readFileSync(new URL(`../../contracts/artifacts/contracts/${p}.json`, import.meta.url), "utf8"),
        ).abi as { type: string; name?: string; inputs?: Io[]; outputs?: Io[] }[];
        return a.filter((x) => x.name).map(sig);
      };
      interface Io {
        type: string;
        indexed?: boolean;
        components?: Io[];
      }
      const io = (x: Io): string =>
          (x.components ? `(${x.components.map(io).join()})${x.type.slice(5)}` : x.type) +
          (x.indexed ? " indexed" : ""),
        sig = (x: { type: string; name?: string; inputs?: readonly Io[]; outputs?: readonly Io[] }): string =>
          `${x.type} ${x.name}(${(x.inputs ?? []).map(io).join()})${(x.outputs ?? []).map(io).join()}`;
      const all = new Set([
        ...art("TraderVault.sol/TraderVault"),
        ...art("VaultProfile.sol/VaultProfile"),
        ...art("RedemptionQueue.sol/RedemptionQueue"),
        ...art("VaultFactory.sol/VaultFactory"),
        ...art("LevelManager.sol/LevelManager"),
        ...art("PlatformAdmin.sol/PlatformAdmin"),
      ]);
      assert.deepEqual(
        [...vaultAbi, ...factoryAbi, ...levelAbi, ...adminAbi]
          .map((x) => sig(x as never))
          .filter((s) => !all.has(s)),
        [],
      );
    },
  );
  it("a database is bound to one deployment, secret and mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-")),
      e = { ...env, DB_PATH: join(dir, "a.db") };
    buildApp(loadConfig(e)).db.close();
    buildApp(loadConfig(e)).db.close();
    assert.throws(() => buildApp(loadConfig({ ...e, FACTORY_ADDRESS: LM })), /different deployment/);
    assert.throws(
      () => buildApp(loadConfig({ ...e, RELAY_MASTER_SECRET: "7a1b".repeat(16) })),
      /different deployment/,
    );
    rmSync(dir, { recursive: true, force: true });
  });
});
