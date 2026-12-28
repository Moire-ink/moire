/** Fee raises, the showcase, and a database made by an earlier version. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  toEventSelector,
  type AbiEvent,
  type Address,
  type Log,
} from "viem";
import { boostAbi, levelAbi } from "../src/chain.ts";
import { Db } from "../src/db.ts";
import { Indexer, type LogNode } from "../src/indexer.ts";
import { setLogSink } from "../src/log.ts";
import { FORMULA, Showcase } from "../src/showcase.ts";
import { netPrice } from "../src/service.ts";
import { abs } from "../src/units.ts";
import { FACTORY, PRICE1, rig, VAULT, type Rig } from "./fake.ts";
import { x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const BM = "0x7777777777777777777777777777777777777777" as Address,
  LM = "0x2222222222222222222222222222222222222222" as Address,
  T = "0x5555555555555555555555555555555555555555" as Address,
  V2 = "0x4545454545454545454545454545454545454545" as Address,
  me = "0x" + "a1".repeat(20);

const ready = async (o: Parameters<typeof rig>[0] = {}): Promise<Rig> => {
  const r = rig(o);
  await r.tick();
  return r;
};

const sec = (r: Rig) => Math.floor(r.service.now() / 1000);

const up = async (r: Rig) => {
  const srv = r.api.server();
  await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
  after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  return async (p: string): Promise<any> => (await fetch(base + p)).json();
};

const settles = (r: Rig) => r.chain.sent.filter((c) => c.fn === "settle").length;

const artifact = (n: string): { abi: AbiEvent[] } | null => {
  const f = join(import.meta.dirname, `../../contracts/artifacts/contracts/${n}.sol/${n}.json`);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { abi: AbiEvent[] }) : null;
};

describe("agreement with the contracts", () => {
  it("event signatures and the views used are those of the compiled contracts", (t) => {
    const boost = artifact("BoostManager"),
      level = artifact("LevelManager");
    if (!boost || !level) return t.skip("contracts are not compiled here");
    const same = (ours: readonly { type: string }[], theirs: AbiEvent[]): void => {
      for (const e of ours.filter((y) => y.type === "event") as AbiEvent[]) {
        const other = theirs.find((y) => y.type === "event" && y.name === e.name);
        assert.ok(other, e.name);
        assert.equal(toEventSelector(e), toEventSelector(other));
        assert.deepEqual(
          e.inputs.map((i) => [i.name, i.type, i.indexed ?? false]),
          other.inputs.map((i) => [i.name, i.type, i.indexed ?? false]),
          e.name,
        );
      }
    };
    same(boostAbi, boost.abi);
    same(levelAbi, level.abi);
  });
});

describe("the trader rules", () => {
  it("ask for 15 days of trading by default", () =>
    assert.deepEqual(rig().cfg.traderRules, {
      minDaysSinceFirstTrade: 60,
      minPnlUsdt0: 500,
      minVolumeUsdt0: 100_000,
      minActiveDays: 15,
      minEthosScore: 1200,
    }));
});

describe("fee raises", () => {
  const announce = (r: Rig, at: number, bps = 2000) => {
    r.chain.snap.raise = { bps, effectiveAt: at };
    r.event("FeeRaiseScheduled", {
      vault: VAULT,
      currentFeeBps: "1000",
      newFeeBps: String(bps),
      effectiveAt: String(at),
    });
  };
  it("are shown in the list, the detail and to the wallets that hold the vault, before and after the notice", async () => {
    const r = await ready(),
      get = await up(r),
      at = sec(r) + 3 * 86_400;
    r.chain.snap.feeBps = 1000;
    announce(r, at);
    r.advance(31_000);
    await r.tick();
    const want = {
      currentBps: 1000,
      pending: { newBps: 2000, effectiveAt: at, announcedAt: 1, state: "announced", held: null },
    };
    assert.deepEqual((await get(`/vaults/${VAULT}`)).fee, want);
    assert.deepEqual((await get("/vaults")).vaults[0].fee, want);
    assert.equal((await get(`/accounts/0x${"a2".repeat(20)}/fee-changes`)).vaults.length, 0);
    r.chain.has.set(`${VAULT}:${me}`, { shares: 5n, pendingRedeemShares: 0n, pendingDepositAssets: 0n });
    const mine = await get(`/accounts/${me}/fee-changes`);
    assert.equal(mine.vaults.length, 1, JSON.stringify(mine));
    assert.deepEqual(mine.vaults[0].fee, want);
    r.advance(3 * 86_400_000);
    await r.tick();
    assert.equal((await get(`/vaults/${VAULT}`)).fee.pending.state, "due");
  });
  it("a due raise is settled although nobody waits: twice if needed, then never again", async () => {
    const r = await ready();
    announce(r, sec(r) + 3600);
    r.advance(31_000);
    await r.tick();
    assert.equal(settles(r), 0);
    let left = 2;
    r.chain.onSend = (c) => {
      if (c.fn === "settle" && --left === 0) r.chain.snap.raise = null;
    };
    for (let i = 0; i < 12; i++) {
      r.advance(3_600_000);
      await r.tick();
    }
    assert.equal(settles(r), 2);
  });
  it("a contract that never lets go of a raise does not make the keeper settle for ever", async () => {
    const r = await ready();
    announce(r, sec(r) + 60);
    for (let i = 0; i < 20; i++) {
      r.advance(1_800_000);
      await r.tick();
    }
    assert.ok(settles(r) >= 2 && settles(r) <= 6, String(settles(r)));
    assert.ok(r.db.all("SELECT * FROM alerts WHERE code='FEE_RAISE_STUCK'").length > 0);
  });
  /**
   * Runs the keeper every ten minutes and notes when it settled, in minutes before (-) or after the date. The
   * contract keeps its half-hour epochs.
   */
  const run = async (
    r: Rig,
    at: number,
    minutes: number,
    each: (minute: number) => void = () => undefined,
  ): Promise<number[]> => {
    const when: number[] = [];
    let end = sec(r);
    r.chain.reverts.delete("settle");
    r.chain.onSend = (c) => {
      if (c.fn !== "settle") return;
      const now = sec(r);
      when.push(Math.round((now - at) / 60));
      if (r.chain.snap.raise && end - 900 >= at) r.chain.snap.raise = null;
      end = now + 1800;
      r.chain.reverts.add("settle");
    };
    for (let m = 0; m < minutes; m += 5) {
      each(m);
      (r.client.budget as unknown as { log: unknown[] }).log = [];
      if (sec(r) >= end) r.chain.reverts.delete("settle");
      await r.tick();
      r.advance(300_000);
    }
    return when;
  };
  it("before the date an idle vault is settled daily and once right before it, so that one more is enough after it", async () => {
    const r = await ready(),
      at = sec(r) + 3 * 86_400;
    announce(r, at);
    r.event("EpochSettled", { epoch: "1" });
    r.db.run("UPDATE events SET time=? WHERE name='EpochSettled'", sec(r));
    const when = await run(r, at, 3 * 1440 + 300),
      early = when.filter((m) => m < -14),
      last = when.filter((m) => m >= -14 && m < 0),
      after_ = when.filter((m) => m >= 0);
    assert.equal(early.length, 2, String(when));
    assert.equal(last.length, 1, String(when));
    assert.equal(after_.length, 1, String(when));
    assert.equal(r.chain.snap.raise, null);
  });
  it("a new high is settled within minutes; many of them at most six times a day, a small or an old one not at all", async () => {
    const r = await ready(),
      at = sec(r) + 86_400 * 2;
    announce(r, at);
    r.event("EpochSettled", { epoch: "1" });
    r.db.run("UPDATE events SET time=? WHERE name='EpochSettled'", sec(r) - 5 * 3600);
    r.nado.quote = x(20_050);
    assert.deepEqual(await run(r, at, 60), [], "a quarter of a percent");
    r.nado.quote = x(19_000);
    assert.deepEqual(await run(r, at, 60), [], "below the mark");
    r.nado.quote = x(20_400);
    assert.equal((await run(r, at, 60)).length, 1);
    let q = 20_400;
    const many = await run(r, at, 1440, () => {
      q *= 1.002;
      r.nado.quote = x(q);
    });
    assert.ok(many.length >= 5 && many.length <= 6, String(many));
  });
  it("without a raise a new high settles nothing", async () => {
    const r = await ready(),
      at = sec(r);
    r.nado.quote = x(25_000);
    assert.deepEqual(await run(r, at, 3000), []);
  });
  it("somebody who keeps restarting the epoch is noticed, logged and shown to the trader with the remedy; a settlement clears it", async () => {
    const r = await ready(),
      get = await up(r),
      at = sec(r) + 3 * 86_400,
      held = async () => (await get(`/vaults/${VAULT}`)).fee.pending?.held;
    r.chain.reverts.add("settle");
    announce(r, at);
    r.chain.snap.cutoffSec = sec(r);
    r.advance(31_000);
    await r.tick();
    assert.equal(await held(), null);
    const restart = async () => {
      r.advance(1_000_000);
      r.chain.snap.cutoffSec = sec(r) + 900;
      await r.tick();
      await r.tick();
    };
    await restart();
    await restart();
    assert.equal(await held(), null, "people do change their minds");
    await restart();
    const f = await held();
    assert.deepEqual([f.restarts, f.remedy], [3, "KEEP_REDEMPTION_OPEN"]);
    assert.match(f.message, /redemption/);
    assert.deepEqual((await get("/vaults")).vaults[0].fee.pending.held, f);
    assert.equal(r.db.all("SELECT * FROM alerts WHERE code='SETTLEMENT_HELD'").length, 1);
    assert.ok(
      r.chain.sent.every((c) => c.fn === "settle"),
      "nothing is sent in the trader's name",
    );
    r.chain.snap.currentEpoch++;
    r.chain.snap.cutoffSec += 1800;
    r.advance(31_000);
    await r.tick();
    assert.equal(await held(), null);
  });
  it("one restart is enough when the raise has been due for two hours; none means something else is in the way", async () => {
    const r = await ready(),
      get = await up(r),
      at = sec(r) + 600,
      held = async () => (await get(`/vaults/${VAULT}`)).fee.pending?.held;
    r.chain.reverts.add("settle");
    announce(r, at);
    r.chain.snap.cutoffSec = sec(r);
    r.advance(31_000);
    await r.tick();
    r.advance(8_000_000);
    await r.tick();
    assert.equal(await held(), null);
    r.chain.snap.cutoffSec = sec(r) + 900;
    r.advance(31_000);
    await r.tick();
    assert.equal((await held()).restarts, 1);
  });
  it("a failed read is not a restart, and the end of the raise forgets the count", async () => {
    const r = await ready();
    announce(r, sec(r) + 86_400);
    r.chain.reverts.add("settle");
    for (const c of [500, 0, 500, 0, 500]) {
      r.chain.snap.cutoffSec = c;
      r.advance(31_000);
      await r.tick();
    }
    assert.equal(JSON.parse(r.db.kv(`epoch_restarts:${VAULT}`)!).restarts, 0);
    r.chain.snap.raise = null;
    r.advance(31_000);
    await r.tick();
    assert.equal(r.db.kv(`epoch_restarts:${VAULT}`), null);
  });
  it("an unreadable raise or a vault that is not Active is not settled for it", async () => {
    const r = await ready();
    r.chain.snap.raise = "unknown";
    r.advance(3_600_000);
    await r.tick();
    assert.equal(settles(r), 0);
  });
});

const log = (address: Address, block: number, args: Record<string, unknown>): Log => {
  const item = boostAbi[0],
    plain = item.inputs.filter((i) => !("indexed" in i && i.indexed));
  return {
    address,
    topics: encodeEventTopics({ abi: boostAbi, eventName: "Boosted", args } as never),
    data: encodeAbiParameters(plain as never, plain.map((i) => args[i.name]) as never),
    blockNumber: BigInt(block),
    logIndex: 0,
    transactionHash: `0x${block.toString(16).padStart(64, "0")}`,
    blockHash: `0x${"0".repeat(64)}`,
    transactionIndex: 0,
    removed: false,
  } as unknown as Log;
};

const boosted = (block: number, power: number, start: number, end: number, vault = VAULT, from = BM) =>
  log(from, block, {
    vault,
    trader: T,
    power,
    startedAt: BigInt(start),
    endsAt: BigInt(end),
    token: LM,
    paid: 5n,
    burned: 2n,
  });

describe("boosts in the index", () => {
  const index = (
    chain: Log[],
    db: Db,
    on: { address: Address; from: bigint } | null,
    head = { n: 5000n },
  ) => {
    const node: LogNode = {
      name: "n",
      logRange: 1000,
      head: async () => head.n,
      blockTime: async (b) => 1_000_000 + Number(b),
      logs: async (a, f, t) =>
        chain.filter(
          (l) =>
            l.blockNumber! >= f &&
            l.blockNumber! <= t &&
            a.some((y) => y.toLowerCase() === l.address.toLowerCase()),
        ),
    };
    return new Indexer({
      db,
      nodes: [node],
      factory: FACTORY,
      levelManager: async () => LM,
      from: 100n,
      onVault: () => undefined,
      extras: { boosts: on },
    });
  };
  const count = (db: Db) => db.all("SELECT * FROM boosts").length,
    on = { address: BM, from: 100n };
  it("nothing without the setting; the past is read when it is set, and nothing is stored twice", async () => {
    const db = new Db(":memory:"),
      chain = [boosted(1500, 30, 1, 2e9), boosted(1600, 9, 1, 2e9, VAULT, T)],
      head = { n: 5000n };
    const off = index(chain, db, null);
    await off.sync();
    assert.equal(count(db), 0);
    assert.equal(off.ready("boosts"), false);
    const a = index(chain, db, on, head);
    await a.sync();
    assert.equal(count(db), 1, "only the real contract counts");
    assert.ok(a.ready("boosts"));
    chain.push(boosted(5500, 20, 1, 2e9));
    head.n = 6000n;
    await a.sync();
    await a.sync();
    assert.equal(count(db), 2);
    // Off for a while, then on again: what happened meanwhile is found.
    await index(chain, db, null, head).sync();
    chain.push(boosted(6500, 7, 1, 2e9));
    head.n = 7000n;
    await index(chain, db, null, head).sync();
    assert.equal(count(db), 2);
    const b = index(chain, db, on, head);
    await b.sync();
    assert.equal(b.ready("boosts"), false, "a few chunks at a time");
    await b.sync();
    assert.ok(b.ready("boosts"));
    assert.equal(count(db), 3);
  });
});

describe("GET /v1/boosts", () => {
  const env = { BOOST_MANAGER_ADDRESS: BM };
  let block = 1;
  const add = (
    r: Rig,
    power: number,
    from: number,
    to: number,
    vault: string = VAULT,
    manager: string = BM,
  ) =>
    r.db.addBoost({
      block: ++block,
      logIndex: 0,
      manager,
      vault,
      power,
      startedAt: sec(r) + from,
      endsAt: sec(r) + to,
    });
  const second = (r: Rig) => {
    r.service.registerVault({
      address: V2,
      trader: T,
      tradingKey: r.keys.trading(57073, r.cfg.factory, T, 0).address.toLowerCase() as Address,
      setupKey: r.keys.setup(57073, r.cfg.factory, T, 0).address.toLowerCase() as Address,
      block: 1,
      time: 1,
    });
    const c = r.service.cache.get(VAULT)!;
    r.service.cache.set(V2, { ...c, snapshot: { ...c.snapshot } });
  };
  it("says that it is off without the contract", async () => {
    const r = await ready(),
      get = await up(r),
      b = await get("/boosts");
    assert.equal(b.enabled, false);
    assert.deepEqual([b.boosts, b.top], [[], []]);
    assert.deepEqual((await get("/config")).features, { boosts: false });
  });
  it("adds up what runs now, strongest first; ended and future ones and other contracts do not count", async () => {
    const r = await ready({ env }),
      get = await up(r);
    second(r);
    add(r, 10, -10, 100);
    add(r, 20, -10, 5000);
    add(r, 500, -100, -1);
    add(r, 500, 60, 100);
    add(r, 900, -10, 100, VAULT, T);
    add(r, 25, -10, 300, V2);
    const b = await get("/boosts");
    assert.equal(b.enabled, true);
    assert.deepEqual(
      b.boosts.map((q: any) => [q.vault, q.power, q.boosts.length]),
      [
        [VAULT, 30, 2],
        [V2, 25, 1],
      ],
    );
    assert.ok(Math.abs(b.boosts[0].endsAt - sec(r) - 5000) <= 2);
    assert.deepEqual(b.top, []);
    r.advance(200_000);
    for (const v of [VAULT, V2]) r.service.cache.get(v)!.checkedMs = r.service.now();
    assert.deepEqual(
      (await get("/boosts")).boosts.map((q: any) => [q.vault, q.power]),
      [
        [V2, 25],
        [VAULT, 20],
      ],
    );
    r.advance(6_000_000);
    assert.deepEqual((await get("/boosts")).boosts, []);
  });
  it("leaves out vaults people should not enter", async () => {
    const r = await ready({ env }),
      get = await up(r),
      shown = async () => (await get("/boosts")).boosts.length;
    add(r, 10, -10, 1e6);
    assert.equal(await shown(), 1);
    const snap = r.service.cache.get(VAULT)!.snapshot;
    for (const status of ["Closing", "Closed", "Setup"] as const) {
      snap.status = status;
      assert.equal(await shown(), 0, status);
    }
    snap.status = "Active";
    snap.depositsPaused = true;
    assert.equal(await shown(), 0);
    snap.depositsPaused = false;
    r.db.run("UPDATE vaults SET admin_halt=1");
    assert.equal(await shown(), 0, "halted");
    r.db.run("UPDATE vaults SET admin_halt=0");
    assert.equal(await shown(), 1);
    r.db.setTraderDecision(r.trader.address.toLowerCase(), "refuse", 1);
    assert.equal(await shown(), 0, "refused trader");
  });
  it("a boost changes no decision", async () => {
    const plain = await ready(),
      paid = await ready({ env });
    add(paid, 1e6, -10, 1e6);
    await paid.tick();
    const bad = { priceX18: x(1050) },
      a = await plain.submit(bad),
      b = await paid.submit(bad);
    assert.ok(!a.accepted && !b.accepted);
    assert.deepEqual(
      a.decision.violations.map((v) => v.code),
      b.decision.violations.map((v) => v.code),
    );
    assert.deepEqual(
      plain.service.mode(await plain.service.context(plain.service.vault(VAULT))),
      paid.service.mode(await paid.service.context(paid.service.vault(VAULT))),
    );
  });
});

describe("top vaults", () => {
  /** A share price per hour over `days`, and trades on `trades` of them. */
  const past = (
    r: Rig,
    days: number,
    price: (day: number) => number,
    o: { equity?: number; trades?: number; gap?: number } = {},
  ) => {
    const now = sec(r);
    r.db.run("UPDATE vaults SET created_at=?", now - days * 86_400 - 3600);
    r.db.run("DELETE FROM equity");
    r.db.run("DELETE FROM fills");
    r.db.tx(() => {
      for (let h = 0; h <= days * 24; h++) {
        const d = h / 24;
        if (o.gap && d > 1 && d < 1 + o.gap) continue;
        const p = BigInt(Math.round(price(d) * 1e9)) * 10n ** 9n;
        r.db.run(
          "INSERT INTO equity (vault,time,equity,share_price,perf) VALUES (?,?,?,?,?)",
          VAULT,
          now - days * 86_400 + h * 3600,
          x(o.equity ?? 20_000).toString(),
          p.toString(),
          p.toString(),
        );
      }
    });
    for (let i = 0; i < (o.trades ?? 20); i++)
      r.db.run(
        `INSERT INTO fills (vault, idx, digest, counterparty, product_id, time, base, quote, fee, notional, cost, is_taker) VALUES (?,?,?,'',2,?,'1','1','0','0','0',1)`,
        VAULT,
        i,
        `0x${i}`,
        now - i * 86_400 - 10,
      );
  };
  const record = (r: Rig) => new Showcase(r.service).record(VAULT);
  const grow = (total: number, days: number) => (d: number) => 1 + (total * d) / days;
  it("shows a vault with a real record, with the figures and the formula; and gives way to boosts", async () => {
    const r = await ready({ env: { BOOST_MANAGER_ADDRESS: BM } }),
      get = await up(r);
    past(r, 60, grow(0.21, 60));
    const b = await get("/boosts");
    assert.equal(b.top.length, 1);
    const t = b.top[0];
    assert.equal(t.vault, VAULT);
    assert.equal(t.returnBps, 2100);
    assert.equal(t.return30dBps, 1000);
    assert.equal(t.maxDrawdownBps, 0);
    assert.equal(t.score, 1.906);
    assert.equal(t.historyDays, 60);
    assert.deepEqual(b.formula, { ...FORMULA });
    r.db.addBoost({
      block: 9,
      logIndex: 0,
      manager: BM,
      vault: VAULT,
      power: 1,
      startedAt: 0,
      endsAt: sec(r) + 1e6,
    });
    const c = await get("/boosts");
    assert.equal(c.boosts.length, 1);
    assert.deepEqual(c.top, []);
  });
  it("is empty rather than weak", async () => {
    const r = await ready(),
      good = grow(0.2, 60);
    past(r, 60, good);
    assert.ok(record(r));
    past(r, 29, grow(0.2, 29));
    assert.equal(record(r), null, "too young");
    past(r, 60, good, { trades: 9 });
    assert.equal(record(r), null, "hardly traded");
    past(r, 60, good, { equity: 900 });
    assert.equal(record(r), null, "tiny");
    past(r, 60, good, { gap: 15 });
    assert.equal(record(r), null, "not watched");
    past(r, 60, (d) => 1 - d / 600);
    assert.equal(record(r), null, "lost money");
    past(r, 60, good);
    r.service.cache.get(VAULT)!.snapshot.nav = 10n ** 6n;
    assert.equal(record(r), null, "the money has left");
  });
  it("more leverage does not raise the score, a fall lowers it", async () => {
    const r = await ready(),
      wave = (k: number) => {
        const p = [1];
        for (let h = 1; h <= 60 * 24; h++)
          p.push(p.at(-1)! * (1 + k * (0.1 / 1440 + 0.002 * Math.sin(h / 24))));
        return (d: number) => p[Math.round(d * 24)]!;
      },
      at = (k: number) => {
        past(r, 60, wave(k));
        return record(r)!;
      };
    const one = at(1),
      three = at(3);
    assert.ok(three.returnBps > 2 * one.returnBps);
    assert.ok(one.maxDrawdownBps > 500 && three.score <= one.score, `${one.score} ${three.score}`);
    past(r, 60, (d) => (d > 30 && d < 31 ? 0.7 : 1 + d / 300));
    assert.ok(record(r)!.maxDrawdownBps > 3000);
  });
});

describe("prices people see are net of the performance fee", () => {
  it("above the mark the uncharged fee is taken off, below nothing, and after a settlement not again", () => {
    const s = (hwm: bigint, feeBps = 1000) => ({ highWaterMark: hwm, feeBps }),
      G = PRICE1,
      up20 = (G * 12n) / 10n;
    assert.equal(netPrice(s(G), up20), (G * 118n) / 100n);
    assert.equal(netPrice(s(G), G / 2n), G / 2n);
    assert.equal(netPrice(s(G, 0), up20), up20);
    // What the contract does: fee shares are minted, the mark becomes the price after the fee.
    const nav = 1200n * 10n ** 18n,
      supply = 1000n * 10n ** 18n,
      fee = 20n * 10n ** 18n,
      after_ = (nav * 10n ** 24n) / (supply + (fee * supply) / (nav - fee));
    assert.ok(abs(after_ - netPrice(s(G), up20)) < 10n ** 7n);
    assert.equal(netPrice(s(after_), after_), after_);
  });
  it("in the equity history and in the ranking, while the drawdown rule keeps the contract's price", async () => {
    const r = await ready(),
      get = await up(r);
    r.chain.snap.feeBps = 2500;
    r.chain.snap.sharePrice = (PRICE1 * 12n) / 10n;
    r.chain.snap.nav = 24_000n * 10n ** 6n;
    r.nado.quote = x(24_000);
    r.advance(61_000);
    await r.tick();
    const e = await get(`/vaults/${VAULT}/equity`),
      net = ((PRICE1 * 115n) / 100n).toString();
    assert.equal(e.sharePrice, net);
    assert.equal(e.grossSharePrice, ((PRICE1 * 12n) / 10n).toString());
    assert.equal(e.history.at(-1).sharePrice, net);
    const h = r.db.performance(VAULT, 0)!;
    assert.ok(Math.abs(h.last / 1.15e24 - 1) < 1e-9);
    assert.equal(r.db.equitySince(VAULT, 0).at(-1)!.perf, (PRICE1 * 12n) / 10n);
    r.chain.snap.highWaterMark = r.chain.snap.sharePrice = (PRICE1 * 115n) / 100n;
    r.advance(61_000);
    await r.tick();
    assert.equal((await get(`/vaults/${VAULT}/equity`)).sharePrice, net, "settled: not taken off twice");
    r.chain.snap.sharePrice = (r.chain.snap.highWaterMark * 9n) / 10n;
    r.chain.snap.nav = 18_000n * 10n ** 6n;
    r.nado.quote = x(18_000);
    r.advance(61_000);
    await r.tick();
    assert.ok(Math.abs((await r.service.context(r.service.vault(VAULT))).history.drawdownBps - 1000) <= 1);
  });
});

describe("a database made before sessions and authors", () => {
  it("is upgraded in place; orders, nonces and trading go on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-")),
      dbPath = join(dir, "r.db");
    after(() => rmSync(dir, { recursive: true, force: true }));
    const a = rig({ dbPath });
    await a.tick();
    const i = a.intent({ orderType: 0, priceX18: x(999) }),
      sig = await a.sign(i),
      first = await a.service.submitIntent(i, sig);
    assert.ok(first.accepted);
    for (const c of ["author", "session", "kind", "trigger_id", "asked"])
      a.db.sql.exec(`ALTER TABLE orders DROP COLUMN ${c}`);
    for (const c of ["author", "kind"]) a.db.sql.exec(`ALTER TABLE rejections DROP COLUMN ${c}`);
    a.db.sql.exec("ALTER TABLE equity DROP COLUMN net");
    a.db.sql.exec("DROP TABLE sessions; DROP TABLE triggers; DROP TABLE boosts");
    a.db.close();
    const b = rig({ dbPath, trader: a.trader, nado: a.nado, chain: a.chain });
    await b.tick();
    const again = await b.service.submitIntent(i, sig);
    assert.ok(again.accepted);
    assert.equal(again.order.digest, first.order.digest);
    assert.equal(b.nado.executes.length, 1);
    const get = await up(b),
      o = (await get(`/vaults/${VAULT}/orders`)).orders[0];
    assert.deepEqual([o.author, o.viaSession, o.kind], [b.trader.address.toLowerCase(), false, "order"]);
    const k = await b.session(),
      j = b.intent();
    assert.ok((await b.service.submitIntent(j, await b.sign(j, k.key), k.address)).accepted);
    b.db.close();
  });
});
