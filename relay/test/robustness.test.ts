/**
 * When something around the relay fails: the disk, the database file, the process itself, and clients that
 * send nonsense.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { Db } from "../src/db.ts";
import { setLogSink } from "../src/log.ts";
import { rig, VAULT, type Rig } from "./fake.ts";
import { x } from "./helpers.ts";

before(() => setLogSink(() => undefined));

const why = (a: Awaited<ReturnType<Rig["submit"]>>): string[] =>
  a.accepted ? [] : a.decision.violations.map((v) => v.code);

describe("the database cannot be written for a moment", () => {
  const full = () => {
      throw new Error("database or disk is full");
    },
    sleep = (ms: number) => new Promise((z) => setTimeout(z, ms)),
    says = (r: Rig) =>
      r.submit().then(
        (a) => (a.accepted ? "accepted" : why(a).join()),
        (e: Error) => e.message,
      );
  it("the keeper goes on afterwards; until then and whenever it is late nothing new is opened", async () => {
    const r = rig({ env: { KEEPER_INTERVAL_MS: "500" } }),
      seen: unknown[] = [],
      runner = process.listeners("unhandledRejection"),
      on = (e: unknown) => {
        seen.push(e);
      };
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", on);
    try {
      await r.tick();
      const real = r.db.run;
      r.keeper.start();
      await sleep(700);
      (r.db as any).run = full;
      await sleep(1200);
      assert.ok(r.service.keeperFailures > 0);
      (r.db as any).run = real;
      assert.equal(await says(r), "KEEPER_LATE");
      const last = r.keeper.lastTickMs;
      await sleep(1500);
      assert.ok(r.keeper.lastTickMs > last, "the loop came back");
      assert.equal(r.service.keeperFailures, 0);
      assert.deepEqual(seen, []);
      assert.equal(await says(r), "accepted");
    } finally {
      process.off("unhandledRejection", on);
      for (const f of runner) process.on("unhandledRejection", f as never);
      await r.keeper.stop();
    }
    r.advance(r.cfg.keeperLateMs + 1000);
    assert.match(await says(r), /KEEPER_LATE/, "after less than a minute, not two");
    const o = r.intent({ isBuy: false, reduceOnly: true, priceX18: x(999.5), amountX18: x(1) });
    assert.ok((await r.service.submitIntent(o, await r.sign(o))).accepted, "closing goes on");
  });
  it("a disk that is really full: rows that exist can still be changed, new ones not; nothing is sent that is not stored", async () => {
    const r = rig();
    await r.tick();
    assert.ok((await r.submit()).accepted);
    r.advance(5000);
    await r.tick();
    const pages = r.db.get("PRAGMA page_count")!.page_count as number;
    r.db.sql.exec(`PRAGMA max_page_count=${pages}`);
    let error = "";
    for (let i = 0; i < 300 && !error; i++) {
      r.advance(61_000);
      (r.client.budget as any).log = [];
      await r.keeper.tick();
      error = r.keeper.lastError ?? "";
    }
    assert.match(error, /full/);
    const n = r.nado.executes.length;
    r.advance(r.cfg.keeperLateMs);
    await r.keeper.tick();
    await says(r);
    assert.equal(
      r.nado.executes.filter((e) => e.kind === "place_order").length,
      r.nado.executes.slice(0, n).filter((e) => e.kind === "place_order").length,
    );
    assert.ok(r.service.keeperLate(VAULT));
    r.db.sql.exec("PRAGMA max_page_count=1000000");
    await r.tick();
    assert.equal(r.service.keeperLate(VAULT), false);
    assert.equal(await says(r), "accepted");
  });
  it("pass after pass fails: the process is asked to end, once", async () => {
    const r = rig({ env: { KEEPER_INTERVAL_MS: "500" } }),
      asked: string[] = [];
    await r.tick();
    (r.db as any).run = full;
    for (let i = 0; i < 9; i++) await r.keeper.tick();
    r.keeper.start((w) => asked.push(w));
    await sleep(700);
    assert.deepEqual(asked, [], "not before a minute");
    (r.keeper as any).failingSince -= 60_000;
    await sleep(1200);
    await r.keeper.stop();
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /full/);
  });
  it("starting anew is safe with orders in flight: each is on disk, keeps its part of the limits and is not sent twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-")),
      path = join(dir, "x.db"),
      a = rig({ dbPath: path });
    await a.tick();
    a.nado.next = "processed_no_answer";
    const one = await a.submit({ priceX18: x(1002), amountX18: x(10) });
    a.nado.next = "lost";
    const two = await a.submit({ priceX18: x(1002), amountX18: x(10) });
    assert.ok(one.accepted && two.accepted);
    assert.deepEqual([one.order.status, two.order.status], ["submitting", "submitting"]);
    const rest = await a.submit({
      orderType: 0,
      priceX18: x(990),
      amountX18: x(1),
      expiration: BigInt(Math.floor(a.service.now() / 1000) + 600),
    });
    assert.ok(rest.accepted);
    a.db.close();
    const b = rig({ dbPath: path, nado: a.nado, chain: a.chain, trader: a.trader }),
      sent = b.nado.executes.length; // killed in between: nothing was tidied up
    assert.equal(b.db.liveOrders(VAULT).length, 3);
    assert.equal(b.service.keeperLate(VAULT), true, "nothing new before the first look");
    await b.tick();
    for (let i = 0; i < 10; i++) {
      b.advance(10_000);
      (b.client.budget as any).log = [];
      await b.tick();
    }
    const state = (d: string) => b.db.order(d)!.status;
    assert.deepEqual(
      [state(one.order.digest), state(two.order.digest), state(rest.order.digest)],
      ["filled", "failed", "open"],
    );
    assert.equal(b.nado.executes.length, sent);
    assert.equal(b.db.positions(VAULT).get(2), b.nado.position);
    assert.ok((await b.submit({ amountX18: x(1) })).accepted);
    b.db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  it("a damaged file is not used", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-")),
      path = join(dir, "x.db"),
      db = new Db(path);
    for (let i = 0; i < 3000; i++) db.setKv(`k${i}`, "v".repeat(50));
    db.close();
    new Db(path).close();
    const f = readFileSync(path);
    f.fill(0x5a, 4096 * 12, 4096 * 14);
    writeFileSync(path, f);
    assert.throws(() => new Db(path), /is damaged/);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
});

describe("nonsense instead of a URL", () => {
  it("is answered with 400 and not logged", async () => {
    const r = rig(),
      srv = r.api.server(),
      lines: string[] = [];
    await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
    setLogSink((l) => lines.push(l));
    const ask = (path: string) =>
      new Promise<number>((z, no) => {
        const s = connect((srv.address() as AddressInfo).port, "127.0.0.1", () =>
          s.write(`GET ${path} HTTP/1.1\r\nhost: a\r\nconnection: close\r\n\r\n`),
        );
        let t = "";
        s.on("data", (d) => {
          t += d;
        });
        s.on("end", () => z(Number(t.split(" ")[1])));
        s.on("error", no);
      });
    try {
      for (const p of ["//", "///", "http://[", "//evil/v1/config", "/v1/%zz", "/v1/vaults/%/x"])
        assert.equal(await ask(p), 400, p);
      assert.equal(await ask("/v1/config"), 200);
      assert.deepEqual(lines, []);
    } finally {
      setLogSink(() => undefined);
      srv.closeAllConnections();
      srv.close();
    }
  });
});
