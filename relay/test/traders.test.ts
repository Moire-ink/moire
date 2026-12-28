/**
 * Who may open a vault: X link, history on Nado, Ethos, approvals and refusals by the platform. Everything
 * here plays against somebody who tries to get around it.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig, MAINNET_PHRASE } from "../src/config.ts";
import { ApiError } from "../src/errors.ts";
import { setLogSink } from "../src/log.ts";
import {
  factoryDomain,
  relayDomain,
  traderAdminData,
  xLinkData,
  type TraderAdminAction,
  type XLink,
} from "../src/messages.ts";
import { parseHistory, summarise, type Series } from "../src/nado/history.ts";
import {
  avatarUrl,
  ethosLevel,
  parseHandle,
  parseTweetUrl,
  PublicApis,
  tweetText,
} from "../src/public-apis.ts";
import { DEFAULT_RULES, parseRules, type Guard } from "../src/traders.ts";
import { FACTORY, free, goodPast, rig, VAULT, ZERO, type PastAccount, type Rig } from "./fake.ts";

before(() => setLogSink(() => undefined));

const HOUR = 3_600_000,
  DAY = 24 * HOUR;

const code =
  (c: string, extra?: (e: ApiError) => void) =>
  (e: unknown): boolean => {
    assert.ok(e instanceof ApiError, String(e));
    assert.equal(e.code, c, e.message);
    extra?.(e);
    return true;
  };

type Wallet = ReturnType<typeof privateKeyToAccount>;

const wallet = (r?: Rig, past: PastAccount[] = goodPast()): Wallet & { a: Address } => {
  const w = privateKeyToAccount(generatePrivateKey()),
    a = w.address.toLowerCase() as Address;
  r?.nado.past.set(a, past);
  return Object.assign(w, { a });
};

const idOf = (url: string): string => parseTweetUrl(url)!;

const signLink = (r: Rig, w: Wallet, m: XLink): Promise<Hex> =>
  w.signTypedData(xLinkData(57073, r.cfg.factory, m));

/** Challenge, signature, tweet, submit. */
const link = async (
  r: Rig,
  w: Wallet & { a: Address },
  handle: string,
  over: { author?: string; text?: (t: string) => string } = {},
): Promise<string> => {
  const c = r.traders.challenge(w.a, handle),
    url = r.web.post(over.author ?? handle, (over.text ?? ((t) => t))(c.tweetText));
  await r.traders.linkX(c.message, await signLink(r, w, c.message), idOf(url), free);
  return url;
};

let an = 0n;

const decide = async (
  r: Rig,
  action: TraderAdminAction["action"],
  trader: Address = ZERO,
  over: Partial<TraderAdminAction> = {},
  who: Wallet = r.chain.ownerKey,
) => {
  const a: TraderAdminAction = {
    action,
    trader,
    params: "",
    reason: "because",
    nonce: ++an,
    deadline: BigInt(Math.floor(r.service.now() / 1000) + 60),
    ...over,
  };
  return r.traders.admin(a, await who.signTypedData(traderAdminData(57073, r.cfg.factory, a))) as Promise<
    Record<string, any>
  >;
};

const failing = async (r: Rig, t: Address): Promise<string[]> =>
  (await r.traders.evaluate(t, free)).rules.filter((x) => x.status === "fail").map((x) => x.id);

describe("X: what is accepted as input", () => {
  it("tweet addresses", () => {
    for (const [u, id] of [
      ["https://x.com/jack/status/20", "20"],
      ["https://twitter.com/jack/status/20?s=20&t=abc", "20"],
      ["https://mobile.twitter.com/a_1/status/1234567890123456789", "1234567890123456789"],
      ["https://x.com/i/web/status/20", "20"],
      ["https://www.x.com/jack/status/20/photo/1", "20"],
      [" https://x.com/jack/status/20 ", "20"],
    ])
      assert.equal(parseTweetUrl(u), id, u);
    for (const u of [
      "http://x.com/jack/status/20",
      "https://x.com.evil.io/jack/status/20",
      "https://evil.io/x.com/jack/status/20",
      "https://x.com@evil.io/jack/status/20",
      "https://x.com:8080/jack/status/20",
      "https://127.0.0.1/jack/status/20",
      "https://x.com/jack/status/",
      "https://x.com/jack/status/0",
      "https://x.com/jack/status/20abc",
      "https://x.com/jack/status/12345678901234567890",
      "https://x.com/../status/20",
      "https://x.com/jack/status/20 https://evil.io",
      "https://x.com/jack/status/20\nx",
      "file:///etc/passwd",
      "20",
      "",
      null,
      20,
      {},
      ["https://x.com/jack/status/20"],
      "https://x.com/jack/status/20?" + "a".repeat(400),
    ])
      assert.equal(parseTweetUrl(u), null, String(u));
  });
  it("handles", () => {
    assert.equal(parseHandle(" @Jack_1 "), "Jack_1");
    for (const h of ["", "@", "a b", "toolonghandle_16", "../x", "a/b", "é", "@@a", 5, null])
      assert.equal(parseHandle(h), null, String(h));
  });
  it("the text of a tweet, and only that", () => {
    const html = (p: string, name = "N") =>
      `<blockquote class="twitter-tweet"><p lang="en" dir="ltr">${p}</p>&mdash; ${name} (@n) <a href="https://x.com/n/status/1">d</a></blockquote>`;
    assert.equal(
      tweetText(html('a &amp; b &lt;c&gt;<br>d <a href="https://t.co/x">t.co/x</a> &#39;&#x41;')),
      "a & b <c>\nd t.co/x 'A",
    );
    assert.equal(
      tweetText(html("hello", "moire-aaaaaaaaaaaa")),
      "hello",
      "the display name is not part of it",
    );
    assert.equal(tweetText("<script>x</script>"), null);
    assert.equal(tweetText(""), null);
    assert.equal(tweetText(html("&#99999999; &#0; &amp;lt;")), "&#99999999;  &lt;", "decoded once");
  });
  it("only the fixed host is asked, with the number and nothing else", async () => {
    const r = rig(),
      w = wallet(r);
    await link(r, w, "alice");
    const x = r.web.calls.filter((u) => u.includes("publish"));
    assert.ok(
      x.length === 1 &&
        /^https:\/\/publish\.x\.com\/oembed\?omit_script=1&dnt=1&url=https%3A%2F%2Fx\.com%2Fi%2Fstatus%2F\d+$/.test(
          x[0]!,
        ),
    );
  });
  it("at most 40 looks a minute, whoever asks", async () => {
    let n = 0,
      t = 0;
    const a = new PublicApis({
      ethosClient: "t",
      now: () => t,
      fetch: (async () => {
        n++;
        return new Response("", { status: 404 });
      }) as typeof fetch,
    });
    for (let i = 0; i < 40; i++) await a.tweet("5");
    await assert.rejects(a.tweet("5"), code("X_UNAVAILABLE"));
    assert.equal(n, 40);
    t = 60_001;
    assert.equal(await a.tweet("5"), null);
  });
  it("odd answers count as 'X is down', never as proof", async () => {
    const good = {
      url: "https://x.com/alice/status/77",
      author_url: "https://x.com/alice",
      html: "<blockquote><p>t</p></blockquote>",
    };
    const ask = (body: unknown, status = 200) =>
      new PublicApis({
        ethosClient: "t",
        fetch: (async () =>
          new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as typeof fetch,
      }).tweet("77");
    assert.deepEqual(await ask(good), { id: "77", author: "alice", text: "t" });
    for (const b of [
      { ...good, author_url: "https://evil.io/alice" },
      { ...good, author_url: "https://x.com/alice/../bob" },
      { ...good, url: "https://x.com/alice/status/78" },
      { ...good, html: 5 },
      { ...good, html: "<p>t</p>" },
      "null",
      "[]",
      "not json",
      "x".repeat(200_000),
    ])
      await assert.rejects(ask(b), code("X_UNAVAILABLE"));
    for (const s of [429, 500, 302, 401]) await assert.rejects(ask(good, s), code("X_UNAVAILABLE"));
    assert.equal(await ask("gone", 404), null);
  });
});

describe("X: linking", () => {
  it("works, keeps the spelling X uses, and repeats without harm", async () => {
    const r = rig(),
      w = wallet(r),
      c = r.traders.challenge(w.a, "alice"),
      sig = await signLink(r, w, c.message),
      url = r.web.post("Alice", `gm!\n${c.tweetText.replace(w.a, w.address)} #moire`);
    assert.match(c.code, /^moire-[a-z2-9]{12}$/);
    assert.ok(c.tweetText.length <= 280 && c.intentUrl.startsWith("https://x.com/intent/post?text="));
    for (let i = 0; i < 2; i++) await r.traders.linkX(c.message, sig, idOf(url), free);
    const p = await r.traders.profile(w.a);
    assert.equal(p.x!.handle, "Alice");
    assert.equal(p.x!.status, "verified");
    assert.equal(p.x!.tweetUrl, `https://x.com/Alice/status/${idOf(url)}`);
    assert.deepEqual(p.x!.previousHandles, []);
  });
  it("signature: another wallet's, an altered handle, a made up nonce, an expired challenge; none of them reaches X", async () => {
    const r = rig(),
      w = wallet(r),
      other = wallet(r),
      { message: m } = r.traders.challenge(w.a, "alice"),
      sig = await signLink(r, w, m);
    await assert.rejects(r.traders.linkX(m, await signLink(r, other, m), "5", free), code("BAD_SIGNATURE"));
    for (const bad of [
      { ...m, handle: "bob" },
      { ...m, handle: "Alice" },
      { ...m, trader: other.a },
      { ...m, nonce: 1n },
      { ...m, expiry: m.expiry + 9999n },
    ])
      await assert.rejects(
        r.traders.linkX(bad, await signLink(r, bad.trader === other.a ? other : w, bad), "5", free),
        code("BAD_CHALLENGE"),
      );
    r.advance(31 * 60_000);
    await assert.rejects(r.traders.linkX(m, sig, "5", free), code("CHALLENGE_EXPIRED"));
    assert.equal(r.web.calls.length, 0);
  });
  it("a tweet by somebody else, without the code, without the wallet, or with the code inside a longer word", async () => {
    const r = rig(),
      w = wallet(r);
    await assert.rejects(link(r, w, "alice", { author: "mallory" }), code("X_WRONG_AUTHOR"));
    for (const text of [
      () => "hello",
      (t: string) => t.replace(w.a, ""),
      (t: string) => t.replace(/moire-\w+/, ""),
      (t: string) => t + "x",
      (t: string) => t.replace("moire-", "xmoire-"),
      (t: string) => t.replace(w.a, w.a + "0"),
    ])
      await assert.rejects(link(r, w, "alice", { text }), code("X_CODE_NOT_FOUND"));
    const { message: m } = r.traders.challenge(w.a, "alice");
    await assert.rejects(
      r.traders.linkX(m, await signLink(r, w, m), "99999", free),
      code("X_TWEET_NOT_FOUND"),
    );
    assert.equal(r.db.xLink(w.a), null);
  });
  it("the tweet of another trader proves nothing for me", async () => {
    const r = rig(),
      a = wallet(r),
      m = wallet(r),
      url = await link(r, a, "alice"),
      c = r.traders.challenge(m.a, "alice");
    await assert.rejects(
      r.traders.linkX(c.message, await signLink(r, m, c.message), idOf(url), free),
      code("X_CODE_NOT_FOUND"),
    );
  });
  it("one X account, one wallet: also in another spelling, at the same moment, and by its number under a new name", async () => {
    const r = rig(),
      [a, b, c, d] = [wallet(r), wallet(r), wallet(r), wallet(r)];
    await link(r, a, "alice");
    await assert.rejects(link(r, b, "ALICE"), code("X_ALREADY_LINKED"));
    const both = await Promise.allSettled([link(r, c, "carol"), link(r, d, "carol")]);
    assert.equal(both.filter((x) => x.status === "fulfilled").length, 1);
    r.web.users.set("dave", { score: 1300, id: "42" });
    r.web.users.set("dave2", { score: 1300, id: "42" });
    const e = wallet(r),
      f = wallet(r);
    await link(r, e, "dave");
    await assert.rejects(link(r, f, "dave2"), code("X_ALREADY_LINKED"));
  });
  it("a name that changed hands: the old wallet follows its account, the new owner gets the name", async () => {
    const r = rig(),
      a = wallet(r),
      b = wallet(r);
    await link(r, a, "alice");
    r.web.rename("alice", "alice_new");
    await link(r, b, "alice");
    assert.equal(r.db.xLink(a.a)!.handle, "alice_new");
    assert.equal(r.db.xLink(b.a)!.handle, "alice");
    assert.deepEqual((await r.traders.profile(a.a)).x!.previousHandles, ["alice"]);
  });
  it("two accounts that swapped names, and a ring of three, sort themselves out", async () => {
    const r = rig(),
      w = [wallet(r), wallet(r), wallet(r)],
      names = ["n0", "n1", "n2"];
    for (const i of [0, 1, 2]) await link(r, w[i]!, names[i]!);
    const all = [...r.web.tweets.values()];
    for (const t of all) {
      const i = names.indexOf(t.author);
      if (i >= 0) t.author = names[(i + 1) % 3]!;
    }
    r.advance(2 * HOUR);
    await r.traders.recheck(r.db.xLink(w[0]!.a)!, free);
    assert.deepEqual(
      w.map((x) => [r.db.xLink(x.a)!.handle, r.db.xLink(x.a)!.conflict]),
      [
        ["n1", false],
        ["n2", false],
        ["n0", false],
      ],
    );
  });
  it("one account under two wallets by changing its name in between: the older link stands", async () => {
    const r = rig(),
      a = wallet(r),
      b = wallet(r);
    await link(r, a, "alice");
    r.web.rename("alice", "alice2");
    r.advance(1000);
    await link(r, b, "alice2");
    r.advance(2 * HOUR);
    await r.traders.evaluate(a.a, free);
    assert.equal(r.db.xLink(a.a)!.conflict, false);
    assert.equal(r.db.xLink(b.a)!.conflict, true);
    assert.deepEqual(await failing(r, b.a), ["x_verified"]);
    assert.equal((await r.traders.profile(b.a)).x!.status, "conflict");
    assert.ok(r.db.alerts(null, 9).some((x) => x.code === "X_CONFLICT"));
    r.advance(2 * HOUR);
    await r.traders.evaluate(b.a, free);
    assert.equal(r.db.xLink(b.a)!.conflict, true, "and stays so");
    await assert.rejects(r.service.approve(b.a, free), code("NOT_ELIGIBLE"));
  });
  it("Ethos was silent when the account was linked: its number is compared later", async () => {
    const r = rig(),
      a = wallet(r),
      b = wallet(r);
    r.web.users.set("alice", { score: 1300, id: "7" });
    r.web.users.set("bob", { score: 1300, id: "7" });
    await link(r, a, "alice");
    r.web.ethosDown = true;
    await link(r, b, "bob");
    r.web.ethosDown = false;
    r.advance(20_000);
    await r.traders.evaluate(b.a, free);
    assert.equal(r.db.xLink(b.a)!.conflict, true);
    r.advance(2 * HOUR);
    await r.traders.evaluate(b.a, free);
    assert.equal(r.db.xLink(b.a)!.conflict, true);
  });
  it("with a vault the name cannot be exchanged, unless it is the same account renamed", async () => {
    const r = rig(),
      t = Object.assign(r.trader, { a: r.trader.address.toLowerCase() as Address });
    await assert.rejects(link(r, t, "clean_name"), code("X_LINKED_TO_VAULT"));
    r.advance(20_000);
    r.web.rename("the_trader", "renamed");
    await link(r, t, "renamed");
    assert.deepEqual((await r.traders.profile(t.a)).x!.previousHandles, ["the_trader"]);
    await decide(r, "unlink_x", t.a);
    await link(r, t, "clean_name");
    assert.deepEqual(
      (await r.traders.profile(t.a)).x!.previousHandles,
      ["the_trader", "renamed"],
      "the past stays visible",
    );
  });
  it("without a vault it can, and the old name stays visible", async () => {
    const r = rig(),
      w = wallet(r);
    await link(r, w, "one");
    await link(r, w, "two");
    const p = await r.traders.profile(w.a);
    assert.equal(p.x!.handle, "two");
    assert.deepEqual(p.x!.previousHandles, ["one"]);
  });
  it("X down: nobody is linked or approved on old proof, the challenge stays usable", async () => {
    const r = rig(),
      w = wallet(r),
      c = r.traders.challenge(w.a, "alice"),
      sig = await signLink(r, w, c.message),
      url = r.web.post("alice", c.tweetText);
    r.web.xDown = true;
    await assert.rejects(r.traders.linkX(c.message, sig, idOf(url), free), code("X_UNAVAILABLE"));
    r.web.xDown = false;
    await r.traders.linkX(c.message, sig, idOf(url), free);
    await r.service.approve(w.a, free);
    r.web.xDown = true;
    await r.service.approve(w.a, free); // looked at within the hour
    r.advance(2 * HOUR);
    await assert.rejects(r.service.approve(w.a, free), code("ELIGIBILITY_UNKNOWN"));
    assert.equal(r.db.xLink(w.a)!.misses, 0);
  });
  it("a vault is not a trader", async () => {
    const r = rig(),
      m = r.traders.challenge(VAULT, "alice").message;
    await assert.rejects(r.traders.linkX(m, "0x00", "5", free), code("BAD_INTENT"));
    await assert.rejects(r.service.approve(VAULT, free), code("BAD_INTENT"));
  });
});

describe("X: a tweet that disappears", () => {
  it("ends new approvals, is shown after the second look, and leaves the vault alone", async () => {
    const r = rig(),
      t = r.trader.address.toLowerCase() as Address;
    await r.tick();
    await r.service.approve(t, free);
    r.web.tweets.clear();
    r.advance(2 * HOUR);
    await assert.rejects(r.service.approve(t, free), code("NOT_ELIGIBLE"));
    assert.equal((await r.traders.profile(t)).x!.status, "verified", "one look may be a hiccup");
    for (let i = 0; i < 5; i++) await r.traders.evaluate(t, free);
    assert.equal(r.db.xLink(t)!.misses, 1, "asking often does not add up");
    r.advance(10 * 60_000);
    await r.traders.evaluate(t, free);
    assert.equal((await r.traders.profile(t)).x!.status, "tweet_missing");
    await r.tick();
    const res = await r.submit();
    assert.ok(res.accepted, "the vault trades on");
    assert.equal(r.db.vault(VAULT)!.adminHalt, false);
  });
  it("many at once count as one look", async () => {
    const r = rig(),
      t = r.trader.address.toLowerCase() as Address;
    r.web.tweets.clear();
    r.advance(2 * HOUR);
    await Promise.all(Array.from({ length: 8 }, () => r.traders.evaluate(t, free)));
    assert.equal(r.db.xLink(t)!.misses, 1);
  });
  it("comes back when X shows it again", async () => {
    const r = rig(),
      t = r.trader.address.toLowerCase() as Address,
      keep = new Map(r.web.tweets);
    r.web.tweets.clear();
    for (let i = 0; i < 3; i++) {
      r.advance(2 * HOUR);
      await r.traders.evaluate(t, free);
    }
    r.web.tweets = keep;
    r.advance(2 * HOUR);
    await r.service.approve(t, free);
    assert.equal((await r.traders.profile(t)).x!.status, "verified");
  });
  it("background: daily, a missing one again within hours, and links that always fail do not block the rest", async () => {
    const r = rig(),
      w = Array.from({ length: 12 }, () => wallet(r)),
      urls: string[] = [];
    for (const [i, x] of w.entries()) {
      urls.push(await link(r, x, `user${i}`));
      r.advance(1000);
    }
    await r.traders.maintain();
    const bad = new Set(urls.slice(0, 6).map((u) => idOf(u)));
    r.web.calls = [];
    r.web.raw = (u) =>
      [...bad].some((id) => u.endsWith(`%2F${id}`)) ? new Response("?", { status: 500 }) : null;
    r.advance(25 * HOUR);
    for (let i = 0; i < 4; i++) {
      await r.traders.maintain();
      r.advance(60_000);
    }
    assert.ok(w.slice(6).every((x) => r.service.now() - r.db.xLink(x.a)!.checkedMs < HOUR));
    assert.ok(w.slice(0, 6).every((x) => r.db.xLink(x.a)!.misses === 0));
    r.web.tweets.delete(idOf(urls[11]!));
    r.advance(25 * HOUR);
    for (let i = 0; i < 4; i++) {
      await r.traders.maintain();
      r.advance(60_000);
    }
    r.advance(2 * HOUR);
    for (let i = 0; i < 4; i++) {
      await r.traders.maintain();
      r.advance(60_000);
    }
    assert.equal(r.db.xLink(w[11]!.a)!.misses, 2);
  });
});

describe("Nado history", () => {
  const S = (p: [number, number, number, number][]): Series => ({
    time: p.map((_, i) => 86_400 * (i + 1)),
    value: p.map((x) => x[0]),
    pnl: p.map((x) => x[1]),
    perpPnl: p.map((x) => x[2]),
    volume: p.map((x) => x[3]),
  });
  const sum = (...a: [number, number, number, number][][]) =>
    summarise(a.map((s, i) => ({ name: `a${i}`, series: S(s) })));
  it("age counts from the first trade, not from the deposit", () => {
    const h = sum([
      [0, 0, 0, 0],
      [100, 0, 0, 0],
      [100, 0, 0, 0],
      [110, 10, 10, 500],
      [110, 10, 10, 500],
      [120, 20, 20, 900],
    ]);
    assert.equal(h.firstTradeAt, 86_400 * 4);
    assert.equal(h.lastTradeAt, 86_400 * 6);
    assert.equal(h.activeDays, 2);
    assert.equal(h.pnl, 20);
  });
  it("drawdown: deposits do not hide a loss, withdrawals are not one", () => {
    assert.equal(
      sum([
        [1000, 0, 0, 0],
        [500, -500, -500, 9],
      ]).maxDrawdownBps,
      5000,
    );
    assert.equal(
      sum([
        [1000, 0, 0, 0],
        [100_500, -500, -500, 9],
      ]).maxDrawdownBps,
      50,
      "a deposit in the same interval: measured on what was there at most",
    );
    assert.equal(
      sum([
        [1000, 0, 0, 1],
        [100, 0, 0, 2],
      ]).maxDrawdownBps,
      0,
    );
    assert.equal(
      sum([
        [1000, 0, 0, 1],
        [0, -1000, -1000, 2],
      ]).maxDrawdownBps,
      10_000,
    );
    assert.equal(
      sum([
        [1000, 0, 0, 1],
        [1500, 500, 500, 2],
        [1200, 200, 200, 3],
        [1400, 400, 400, 4],
      ]).maxDrawdownBps,
      2000,
    );
  });
  it("accounts are added up, also when one began later", () => {
    const a = S([
        [100, 10, 10, 5],
        [100, 10, 10, 5],
        [100, 10, 10, 5],
      ]),
      b: Series = { time: [2 * 86_400], value: [50], pnl: [-30], perpPnl: [-30], volume: [7] },
      h = summarise([
        { name: "a", series: a },
        { name: "b", series: b },
      ]);
    assert.equal(h.pnl, -20);
    assert.equal(h.volume, 12);
    assert.equal(h.accountValue, 150);
  });
  it("a changed format is an error, not a zero", () => {
    const f = () =>
      ({
        spot: { accountValueHistory: [[1, "1"]], pnlHistory: [[1, "1"]], volumeHistory: [[1, "1"]] },
        perp: { accountValueHistory: [[1, "1"]], pnlHistory: [[1, "1"]], volumeHistory: [[1, "1"]] },
      }) as any;
    assert.equal(parseHistory(f()).pnl[0], 2);
    for (const spoil of [
      (x: any) => delete x.spot,
      (x: any) => delete x.perp.pnlHistory,
      (x: any) => (x.perp.pnlHistory = []),
      (x: any) => (x.spot.pnlHistory[0][1] = "NaN"),
      (x: any) => (x.spot.pnlHistory[0][1] = 5),
      (x: any) => (x.spot.volumeHistory[0][0] = 2),
      (x: any) => {
        for (const k of ["spot", "perp"])
          for (const q of Object.keys(x[k]))
            x[k][q] = [
              [2, "1"],
              [1, "1"],
            ];
      },
    ]) {
      const x = f();
      spoil(x);
      assert.throws(() => parseHistory(x));
    }
    assert.throws(() => parseHistory(null));
  });
});

describe("rules", () => {
  const with_ = async (past: PastAccount[], env: Record<string, string> = {}) => {
    const r = rig({ env }),
      w = wallet(r, past);
    await link(r, w, "alice");
    return { r, w };
  };
  const days = (n: number, last: [number, number, number, number]): PastAccount => ({
    name: "default",
    days: Array.from({ length: n }, (_, i) => [
      last[0],
      (last[1] * i) / (n - 1),
      (last[2] * i) / (n - 1),
      (last[3] * i) / (n - 1),
    ]),
  });
  it("a good trader passes and gets a signed approval whose origin is kept", async () => {
    const { r, w } = await with_(goodPast()),
      e = await r.traders.evaluate(w.a, free);
    assert.equal(e.eligible, true);
    assert.equal(e.origin, "rules");
    assert.ok(e.rules.every((x) => x.status === "pass"));
    const a = await r.service.approve(w.a, free);
    assert.equal(r.db.vaultApproval(a.tradingKey)!.origin, "rules");
  });
  it("each threshold by itself", async () => {
    for (const [past, want] of [
      [days(30, [1000, 900, 900, 2e5]), "days_since_first_trade"],
      [days(91, [1000, 499, 499, 2e5]), "pnl"],
      [days(91, [1000, 900, 900, 99_999]), "volume"],
    ] as const) {
      const { r, w } = await with_([past]);
      assert.deepEqual(await failing(r, w.a), [want]);
      await assert.rejects(
        r.service.approve(w.a, free),
        code("NOT_ELIGIBLE", (e) => assert.ok((e.extra.eligibility as any).rules.length >= 5)),
      );
    }
  });
  it("a token that rose, or one side of a hedge, is no trading profit", async () => {
    for (const last of [
      [1000, 9000, 100, 2e5],
      [1000, -50, 9000, 2e5],
    ] as const) {
      const { r, w } = await with_([days(91, [...last])]);
      assert.deepEqual(await failing(r, w.a), ["pnl"]);
    }
  });
  it("a loss in the wallet's second account counts; isolated accounts are not counted twice", async () => {
    let c = await with_([...goodPast(), { name: "hidden", days: days(91, [0, -9000, -9000, 1e5]).days }]);
    assert.deepEqual(await failing(c.r, c.w.a), ["pnl"]);
    c = await with_([
      ...goodPast(),
      { name: "iso", isolated: true, days: days(91, [0, -9000, -9000, 1e5]).days },
    ]);
    assert.deepEqual(await failing(c.r, c.w.a), []);
    assert.equal(c.r.nado.pastReads, 1);
  });
  it("hundreds of isolated accounts are fine, too many real ones need the owner", async () => {
    let c = await with_([
      ...goodPast(),
      ...Array.from({ length: 700 }, (_, i) => ({ name: `i${i}`, isolated: true, days: [] })),
    ]);
    assert.equal((await c.r.traders.evaluate(c.w.a, free)).eligible, true);
    c = await with_(Array.from({ length: 9 }, () => goodPast()[0]!));
    assert.equal((await c.r.traders.evaluate(c.w.a, free)).eligible, null);
    assert.equal(c.r.nado.pastReads, 0);
    await decide(c.r, "approve_trader", c.w.a);
    await c.r.service.approve(c.w.a, free);
  });
  it("no account: known to have done nothing, shown as null", async () => {
    const { r, w } = await with_([]),
      e = await r.traders.evaluate(w.a, free);
    assert.equal(e.eligible, false);
    const p = e.rules.find((x) => x.id === "pnl")!;
    assert.deepEqual([p.status, p.value], ["fail", null]);
  });
  it("the archive is down: unknown, not refused and not approved; a stored answer serves an hour", async () => {
    const { r, w } = await with_(goodPast());
    r.nado.archiveDown = true;
    await assert.rejects(r.service.approve(w.a, free), code("ELIGIBILITY_UNKNOWN"));
    r.nado.archiveDown = false;
    r.advance(20_000);
    await r.service.approve(w.a, free);
    r.nado.archiveDown = true;
    r.advance(30 * 60_000);
    await r.service.approve(w.a, free);
    r.advance(HOUR);
    await assert.rejects(r.service.approve(w.a, free), code("ELIGIBILITY_UNKNOWN"));
  });
  it("Ethos: unknown and unscored are neutral, low fails, down is unknown", async () => {
    const at = async (u: { score: number; id: null } | null, down = false) => {
      const r = rig(),
        w = wallet(r);
      if (u) r.web.users.set("alice", u);
      r.web.ethosDown = down;
      await link(r, w, "alice");
      r.advance(20_000);
      const e = await r.traders.evaluate(w.a, free),
        x = e.rules.find((q) => q.id === "ethos_score")!;
      return [e.eligible, x.status, x.value];
    };
    assert.deepEqual(await at(null), [true, "pass", null]);
    assert.deepEqual(await at({ score: 0, id: null }), [true, "pass", null]);
    assert.deepEqual(await at({ score: 1200, id: null }), [true, "pass", 1200]);
    assert.deepEqual(await at({ score: 1199, id: null }), [false, "fail", 1199]);
    assert.deepEqual(await at(null, true), [null, "unknown", null]);
    assert.deepEqual([0, 799, 800, 1199, 1200, 1400, 2800].map(ethosLevel), [
      "untrusted",
      "untrusted",
      "questionable",
      "questionable",
      "neutral",
      "known",
      "renowned",
    ]);
  });
  it("Ethos answering for somebody else is not believed", async () => {
    const { r, w } = await with_(goodPast());
    r.advance(7 * HOUR);
    r.web.raw = (u) =>
      u.includes("ethos") ? Response.json({ username: "vitalik", score: 2500, userkeys: [] }) : null;
    assert.equal((await r.traders.evaluate(w.a, free)).eligible, null);
  });
  it("a page view neither asks anybody nor disturbs the check that follows", async () => {
    const { r, w } = await with_(goodPast()),
      n = r.web.calls.length;
    const p = await r.traders.profile(w.a);
    assert.equal(p.nado, null);
    assert.equal(p.eligibility.eligible, null);
    assert.equal(r.web.calls.length, n);
    assert.equal(r.nado.pastReads, 0);
    assert.equal((await r.traders.evaluate(w.a, free)).eligible, true);
  });
  it("many at once ask once", async () => {
    const { r, w } = await with_(goodPast());
    await Promise.all(Array.from({ length: 20 }, () => r.traders.evaluate(w.a, free)));
    assert.equal(r.nado.pastReads, 1);
  });
  it("one visitor's limit is told to that visitor and not remembered for others", async () => {
    const { r, w } = await with_(goodPast()),
      no: Guard = async () => {
        throw new ApiError(429, "RATE_LIMITED", "slow");
      };
    await assert.rejects(r.traders.evaluate(w.a, no), code("RATE_LIMITED"));
    assert.equal((await r.traders.evaluate(w.a, free)).eligible, true);
  });
  it("no gate, no approval; kill switch first", async () => {
    const { r, w } = await with_(goodPast());
    const g = r.service.gate;
    r.service.gate = null;
    await assert.rejects(r.service.approve(w.a, free), code("ELIGIBILITY_UNKNOWN"));
    r.service.gate = g;
    r.db.setKv("kill", null);
    await r.service.approve(w.a, free);
  });
});

describe("settings", () => {
  const env = {
    RELAY_MASTER_SECRET: "3f".repeat(16) + "a1".repeat(16),
    FACTORY_ADDRESS: FACTORY,
    FACTORY_DEPLOY_BLOCK: "1",
  };
  it("rules: defaults, partial, and mistakes that stop the start", () => {
    assert.deepEqual(loadConfig(env).traderRules, DEFAULT_RULES);
    assert.deepEqual(parseRules('{"minPnlUsdt0":0}'), { ...DEFAULT_RULES, minPnlUsdt0: 0 });
    for (const j of [
      '{"minPnl":5}',
      '{"minPnlUsdt0":"5"}',
      '{"minPnlUsdt0":-1}',
      '{"minPnlUsdt0":null}',
      "[]",
      "null",
      "5",
      "{",
      '{"__proto__":{"a":1}}',
      '{"toString":1}',
    ])
      assert.throws(() => loadConfig({ ...env, TRADER_RULES_JSON: j }), j);
  });
  it("the bypass does not exist for live trading on mainnet", async () => {
    assert.throws(
      () =>
        loadConfig({
          ...env,
          DEV_SKIP_TRADER_CHECKS: "true",
          DRY_RUN: "false",
          CONFIRM_MAINNET: MAINNET_PHRASE,
        }),
      /DEV_SKIP/,
    );
    assert.equal(loadConfig(env).devSkipTraderChecks, false);
    assert.throws(() => loadConfig({ ...env, DEV_SKIP_TRADER_CHECKS: "yes please" }));
    const r = rig({ live: false, env: { DEV_SKIP_TRADER_CHECKS: "true" } }),
      w = wallet(r, []),
      a = await r.service.approve(w.a, free);
    assert.equal(r.db.vaultApproval(a.tradingKey)!.origin, "dev_bypass");
  });
  it("Ethos gets a plain name only", () => {
    assert.equal(loadConfig(env).ethosClient, "vault-relay");
    assert.throws(() => loadConfig({ ...env, ETHOS_CLIENT: "a\r\nb: c" }));
  });
  it("wallets show 'moire'; the factory's domain is untouched", () => {
    assert.equal(relayDomain(57073, FACTORY).name, "moire");
    assert.equal(factoryDomain(57073, FACTORY).name, "InkVaults");
  });
});

describe("admin actions", () => {
  it("approval overrides history and score, never the X account", async () => {
    const r = rig(),
      w = wallet(r, []);
    await decide(r, "approve_trader", w.a);
    await assert.rejects(r.service.approve(w.a, free), code("NOT_ELIGIBLE"));
    r.web.users.set("alice", { score: 100, id: null });
    await link(r, w, "alice");
    const e = await r.traders.evaluate(w.a, free);
    assert.equal(e.eligible, true);
    assert.equal(e.origin, "manual");
    assert.ok(e.rules.filter((x) => x.status !== "pass").every((x) => x.waived));
    await r.service.approve(w.a, free);
    r.nado.archiveDown = r.web.ethosDown = true;
    r.advance(7 * HOUR);
    await r.service.approve(w.a, free);
    await decide(r, "clear_trader", w.a);
    r.nado.archiveDown = false;
    r.advance(20_000);
    await assert.rejects(r.service.approve(w.a, free), code("NOT_ELIGIBLE"));
  });
  it("refusal wins, also over the development bypass, and follows the X account to the next wallet", async () => {
    const r = rig({ live: false, env: { DEV_SKIP_TRADER_CHECKS: "true" } }),
      a = wallet(r),
      b = wallet(r);
    await link(r, a, "alice");
    await decide(r, "refuse_trader", a.a);
    await assert.rejects(r.service.approve(a.a, free), code("NOT_ELIGIBLE"));
    await decide(r, "unlink_x", a.a);
    await link(r, b, "alice");
    assert.ok((await failing(r, b.a)).includes("not_refused"));
    await assert.rejects(r.service.approve(b.a, free), code("NOT_ELIGIBLE"));
    await decide(r, "approve_trader", b.a);
    await r.service.approve(b.a, free);
  });
  it("refused while the approval was being prepared", async () => {
    const r = rig(),
      w = wallet(r);
    await link(r, w, "alice");
    const slow: Guard = async (nado, f) => {
      if (nado) r.db.setTraderDecision(w.a, "refuse", r.service.now());
      return f();
    };
    await assert.rejects(r.service.approve(w.a, slow), code("NOT_ELIGIBLE"));
  });
  it("a vault made with an approval from before the refusal is halted; one made before it is not", async () => {
    for (const [late, want] of [
      [true, true],
      [false, false],
    ] as const) {
      const r = rig(),
        w = wallet(r);
      await link(r, w, "alice");
      const a = await r.service.approve(w.a, free),
        t = Math.floor(r.service.now() / 1000);
      await decide(r, "refuse_trader", w.a);
      const addr = ("0x" + "77".repeat(20)) as Address;
      r.service.registerVault({
        address: addr,
        trader: w.a,
        tradingKey: a.tradingKey,
        setupKey: a.setupKey,
        block: 5,
        time: late ? t + 60 : t - 60,
      });
      assert.equal(r.db.vault(addr)!.adminHalt, want);
    }
  });
  it("a refusal does not touch the vaults that exist", async () => {
    const r = rig(),
      t = r.trader.address.toLowerCase() as Address;
    await r.tick();
    await decide(r, "refuse_trader", t);
    assert.ok((await r.submit()).accepted);
  });
  it("only the owner, once, in time, and not with a signature for something else", async () => {
    const r = rig(),
      w = wallet(r);
    await assert.rejects(decide(r, "approve_trader", w.a, {}, w), code("BAD_SIGNATURE"));
    await decide(r, "approve_trader", w.a, { nonce: 777n });
    await assert.rejects(decide(r, "refuse_trader", w.a, { nonce: 777n }), code("NONCE_USED"));
    await assert.rejects(decide(r, "refuse_trader", w.a, { deadline: 5n }));
    await assert.rejects(
      decide(r, "refuse_trader", w.a, { deadline: BigInt(Math.floor(Date.now() / 1000) + 4000) }),
    );
    r.chain.down = true;
    await assert.rejects(decide(r, "refuse_trader", w.a), code("DATA_UNAVAILABLE"));
    r.chain.down = false;
    assert.equal(r.db.traderDecision(w.a)!.decision, "approve");
    const a: TraderAdminAction = {
        action: "approve_trader",
        trader: w.a,
        params: "",
        reason: "x",
        nonce: 9001n,
        deadline: BigInt(Math.floor(Date.now() / 1000) + 60),
      },
      sig = await r.chain.ownerKey.signTypedData(traderAdminData(57073, r.cfg.factory, a));
    await assert.rejects(r.traders.admin({ ...a, action: "refuse_trader" }, sig), code("BAD_SIGNATURE"));
  });
  it("rules change without a restart, survive one, and can be reset; a mistake costs no nonce", async () => {
    const r = rig(),
      w = wallet(r, [{ name: "default", days: goodPast()[0]!.days.slice(-30) }]);
    await link(r, w, "alice");
    assert.deepEqual(await failing(r, w.a), ["days_since_first_trade"]);
    await assert.rejects(
      decide(r, "set_rules", ZERO, { params: '{"minDays":1}', nonce: 888n }),
      code("BAD_INTENT"),
    );
    const res = await decide(r, "set_rules", ZERO, { params: '{"minDaysSinceFirstTrade":20}', nonce: 888n });
    assert.equal(res.rules.source, "admin");
    assert.equal(r.traders.rules().rules.minVolumeUsdt0, 100_000);
    await r.service.approve(w.a, free);
    await decide(r, "reset_rules");
    assert.equal(r.traders.rules().source, "settings");
    assert.deepEqual(await failing(r, w.a), ["days_since_first_trade"]);
  });
  it("everything is in the log, the reasons only for the owner", async () => {
    const r = rig(),
      w = wallet(r);
    await decide(r, "refuse_trader", w.a, { reason: "secret reason" });
    const { log } = await decide(r, "read_log");
    assert.deepEqual(
      log.map((x: any) => [x.action, x.subject]),
      [
        ["read_log", null],
        ["refuse_trader", w.a],
      ],
    );
    assert.equal(log[1].reason, "secret reason");
    assert.ok(
      !JSON.stringify([
        await r.traders.profile(w.a),
        await r.traders.evaluate(w.a, free),
        r.db.alerts(null, 99),
      ]).includes("secret reason"),
    );
  });
});

describe("over HTTP", () => {
  const up = async (r: Rig) => {
    const srv = r.api.server();
    await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
    after(() => {
      srv.closeAllConnections();
      srv.close();
    });
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
    const j = (v: unknown) =>
        JSON.stringify(v, (_, y: unknown) => (typeof y === "bigint" ? y.toString() : y)),
      out = async (q: Response) => ({ status: q.status, body: (await q.json()) as any });
    return {
      get: async (p: string) => out(await fetch(base + p)),
      post: async (p: string, b: unknown) =>
        out(
          await fetch(base + p, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: j(b),
          }),
        ),
    };
  };
  it("the whole way: challenge, tweet, link, check, approval", async () => {
    const r = rig(),
      h = await up(r),
      w = wallet(r);
    let q = await h.post("/vault-approvals", { trader: w.address });
    assert.equal(q.status, 403);
    assert.equal(q.body.error.code, "NOT_ELIGIBLE");
    assert.equal(q.body.eligibility.eligible, false);
    q = await h.post(`/traders/${w.address}/x-challenge`, { handle: "@Alice" });
    assert.equal(q.status, 200);
    const m = q.body.message,
      cfg = (await h.get("/config")).body;
    assert.equal(cfg.domain.name, "moire");
    assert.ok(cfg.types.XLink);
    assert.equal(cfg.traderRules.rules.minPnlUsdt0, 500);
    const signature = await w.signTypedData({
        domain: cfg.domain,
        types: { XLink: cfg.types.XLink },
        primaryType: "XLink",
        message: m,
      }),
      tweetUrl = r.web.post("Alice", q.body.tweetText);
    q = await h.post(`/traders/${w.address}/x-link`, { link: m, signature, tweetUrl });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    assert.equal(q.body.x.handle, "Alice");
    q = await h.get(`/traders/${w.address}/eligibility`);
    assert.equal(q.status, 200, JSON.stringify(q.body));
    assert.equal(q.body.eligible, true);
    assert.equal(q.body.profile.nado.volumeX18, (900_000n * 10n ** 18n).toString());
    assert.equal(q.body.rulesSource, "settings");
    const h2 = await up(r);
    q = await h2.get(`/traders/${w.address}`);
    assert.equal(q.body.eligibility.eligible, true);
  });
  it("vault page and list carry the trader", async () => {
    const r = rig(),
      h = await up(r);
    await r.tick();
    const v = (await h.get(`/vaults/${VAULT}`)).body;
    assert.equal(v.traderProfile.x.handle, "the_trader");
    assert.equal(v.approval, null);
    assert.deepEqual((await h.get("/vaults")).body.vaults[0].traderX, {
      handle: "the_trader",
      status: "verified",
    });
  });
  it("bad input", async () => {
    const r = rig(),
      h = await up(r),
      w = wallet(r),
      m = r.traders.challenge(w.a, "alice").message,
      signature = await signLink(r, w, m),
      tweetUrl = "https://x.com/alice/status/5",
      L = `/traders/${w.a}/x-link`;
    assert.equal((await h.get("/traders/0x12")).status, 400);
    assert.equal((await h.get(`/traders/${w.a}/nope`)).status, 404);
    assert.equal((await h.post(`/traders/${w.a}/x-challenge`, { handle: "a/../b" })).status, 400);
    for (const b of [
      { link: m, signature, tweetUrl: "https://evil.io/alice/status/5" },
      { link: { ...m, handle: "@alice" }, signature, tweetUrl },
      { link: { ...m, trader: FACTORY }, signature, tweetUrl },
    ])
      assert.equal((await h.post(L, b)).status, 400);
    assert.equal(r.web.calls.length, 0);
  });
  it("a crowd of questions from one place is slowed down before it reaches anybody else", async () => {
    const r = rig(),
      h = await up(r),
      w = Array.from({ length: 40 }, () => wallet(r)),
      all = await Promise.all(w.map((x) => h.get(`/traders/${x.a}/eligibility`)));
    assert.ok(all.some((q) => q.status === 429));
    assert.ok(r.nado.pastReads <= 12, String(r.nado.pastReads));
  });
  it("admin over HTTP: the owner's signature, a reason, and the right kind of target", async () => {
    const r = rig(),
      h = await up(r),
      w = wallet(r),
      send = async (o: Partial<TraderAdminAction>) => {
        const a: TraderAdminAction = {
          action: "refuse_trader",
          trader: w.a,
          params: "",
          reason: "r",
          nonce: ++an,
          deadline: BigInt(Math.floor(Date.now() / 1000) + 60),
          ...o,
        };
        return h.post("/admin/trader-actions", {
          action: a,
          signature: await r.chain.ownerKey.signTypedData(traderAdminData(57073, r.cfg.factory, a)),
        });
      };
    assert.equal((await send({})).status, 200);
    assert.equal((await send({ reason: " " })).status, 400);
    assert.equal((await send({ trader: ZERO })).status, 400);
    assert.equal((await send({ action: "read_log" })).status, 400);
    assert.equal((await send({ params: "{}" })).status, 400);
    assert.equal((await h.get(`/traders/${w.a}`)).body.eligibility.eligible, false);
  });
});

describe("what the vault page shows of the trader", () => {
  const PIC = "https://pbs.twimg.com/profile_images/1/Ab_c-9_200x200.jpg",
    JPG = Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.alloc(3000, 7)]);
  const image =
    (b: Uint8Array, type = "image/jpeg", status = 200) =>
    () =>
      new Response(new Uint8Array(b), { status, headers: { "content-type": type } });
  const serve = async (r: Rig) => {
    const srv = r.api.server();
    await new Promise<void>((z) => srv.listen(0, "127.0.0.1", z));
    after(() => {
      srv.closeAllConnections();
      srv.close();
    });
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    return (p: string, headers = {}) => fetch(base + p, { headers });
  };
  const S = (pnl: number[], volume: number[]): Series => ({
    time: pnl.map((_, i) => (i + 1) * 86_400),
    value: pnl.map(() => 1000),
    pnl,
    perpPnl: pnl,
    volume,
  });
  it("the curve: from just before the first trade to exactly the total, at most 120 points, with the high and the low", () => {
    const h = summarise([{ name: "a", series: S([0, 0, 0, 5, 3], [0, 0, 0, 10, 20]) }]);
    assert.deepEqual(h.history, [
      [3 * 86_400, 0],
      [4 * 86_400, 5],
      [5 * 86_400, 3],
    ]);
    assert.equal(h.history!.at(-1)![1], h.pnl);
    assert.deepEqual(summarise([{ name: "a", series: S([0, 0], [0, 0]) }]).history, []);
    assert.deepEqual(summarise([]).history, []);
    assert.equal(summarise([{ name: "a", series: S([4], [9]) }]).history!.length, 1);
    for (const n of [119, 120, 121, 122, 200, 1500]) {
      const pnl = Array.from({ length: n }, (_, i) => i % 7),
        vol = pnl.map((_, i) => i + 1);
      if (n > 150) {
        pnl[101] = 999;
        pnl[103] = -999;
      }
      const c = summarise([{ name: "a", series: S(pnl, vol) }]).history!;
      assert.ok(c.length <= 120 && c.length >= Math.min(n, 115), `${n}: ${c.length}`);
      assert.deepEqual(c[0], [86_400, 0]);
      assert.deepEqual(c.at(-1), [n * 86_400, pnl[n - 1]]);
      assert.ok(c.every((p, i) => !i || p[0] > c[i - 1]![0]));
      if (n > 150)
        assert.ok(c.some((p) => p[1] === 999) && c.some((p) => p[1] === -999), "thinning hides no fall");
    }
  });
  it("over HTTP: the last point is pnlX18; the vault page stays small", async () => {
    const r = rig(),
      t = r.trader.address.toLowerCase() as Address,
      get = await serve(r);
    await r.tick();
    await r.traders.evaluate(t, free);
    const n = ((await (await get(`/v1/traders/${t}`)).json()) as any).nado;
    assert.ok(n.pnlHistory.length >= 60 && n.pnlHistory.length <= 120);
    assert.equal(n.pnlHistory.at(-1).pnlX18, n.pnlX18);
    assert.equal(n.pnlHistory.at(-1).time, n.asOf);
    assert.equal(
      ((await (await get(`/v1/vaults/${VAULT}`)).json()) as any).traderProfile.nado.pnlHistory,
      undefined,
    );
  });
  it("figures stored by an older version: shown without a curve, then read again", async () => {
    const r = rig(),
      t = r.trader.address.toLowerCase() as Address;
    await r.traders.evaluate(t, free);
    const d = r.db.traderData<any>("nado", t)!;
    delete d.data.history;
    r.db.saveTraderData("nado", t, d.data, d.at);
    const p = await r.traders.profile(t, true);
    assert.equal(p.nado!.pnlHistory, null);
    assert.ok(p.nado!.pnlX18);
    await r.traders.maintain();
    assert.ok((await r.traders.profile(t, true)).nado!.pnlHistory!.length > 60);
  });
  it("which addresses count as a profile picture", () => {
    assert.equal(avatarUrl("https://pbs.twimg.com/profile_images/1/Ab_c-9.jpg"), PIC);
    assert.equal(avatarUrl("https://pbs.twimg.com/profile_images/1/Ab_c-9_normal.jpg"), PIC);
    assert.equal(avatarUrl(PIC), PIC);
    for (const u of [
      null,
      5,
      "",
      "http://pbs.twimg.com/profile_images/1/a.jpg",
      "https://pbs.twimg.com.evil.io/profile_images/1/a.jpg",
      "https://pbs.twimg.com@127.0.0.1/profile_images/1/a.jpg",
      "https://pbs.twimg.com/profile_images/1/../../a.jpg",
      "https://pbs.twimg.com/profile_images/1/a.svg",
      "https://pbs.twimg.com/profile_images/1/a.jpg?x=1",
      "https://pbs.twimg.com/profile_images/1/a.jpg\n",
      "http://169.254.169.254/latest",
    ])
      assert.equal(avatarUrl(u), null, String(u));
  });
  it("the picture comes from the relay, asked for once, whoever looks", async () => {
    const r = rig(),
      w = wallet(r),
      get = await serve(r);
    r.web.users.set("alice", {
      score: 1300,
      id: "7",
      avatar: "https://pbs.twimg.com/profile_images/1/Ab_c-9.jpg",
    });
    r.web.images.set(PIC, image(JPG, "text/html"));
    await link(r, w, "alice");
    await new Promise((z) => setTimeout(z, 20));
    const path = (await r.traders.profile(w.a)).x!.avatar!;
    assert.match(path, new RegExp(`^/v1/traders/${w.a}/avatar\\?v=[0-9a-f]{8}$`));
    for (let i = 0; i < 5; i++) {
      const q = await get(path),
        h = q.headers;
      assert.equal(q.status, 200);
      assert.deepEqual(Buffer.from(await q.arrayBuffer()), JPG);
      assert.deepEqual(
        [h.get("content-type"), h.get("x-content-type-options"), h.get("cross-origin-resource-policy")],
        ["image/jpeg", "nosniff", "cross-origin"],
      );
      assert.match(h.get("cache-control")!, /max-age=86400/);
      assert.match(h.get("content-security-policy")!, /sandbox/);
    }
    assert.equal((await get(path, { "if-none-match": `"${path.split("=")[1]}"` })).status, 304);
    assert.equal(r.web.calls.filter((u) => u.includes("pbs")).length, 1);
    assert.equal((await get(`/v1/traders/${wallet(r).a}/avatar`)).status, 404);
    assert.equal((await get("/v1/traders/0x12/avatar")).status, 400);
    for (let i = 0; i < 2; i++) {
      r.web.tweets.clear();
      r.advance(2 * HOUR);
      await r.traders.recheck(r.db.xLink(w.a)!, free);
    }
    assert.equal((await get(path)).status, 404, "no picture beside a name that is no longer proven");
    assert.equal((await r.traders.profile(w.a)).x!.avatar, null);
  });
  it("not a picture, too large, elsewhere, gone, or the server down: no picture, and nothing else suffers", async () => {
    for (const [avatar, img] of [
      ["https://evil.io/a.jpg", image(JPG)],
      [PIC, image(Buffer.from("<svg onload=alert(1)>"), "image/jpeg")],
      [PIC, image(Buffer.concat([JPG, Buffer.alloc(200_000)]))],
      [PIC, image(JPG, "image/jpeg", 404)],
      [PIC, image(JPG, "image/jpeg", 500)],
      [
        PIC,
        () => {
          throw new Error("down");
        },
      ],
    ] as const) {
      const r = rig(),
        t = r.trader.address.toLowerCase() as Address;
      r.web.users.set("the_trader", { score: 1300, id: "7", avatar });
      r.web.images.set(PIC, img);
      await r.traders.maintain();
      r.advance(7 * HOUR);
      await r.traders.maintain();
      const p = await r.traders.profile(t);
      assert.equal(p.x!.avatar, null);
      assert.equal(p.ethos!.score, 1300);
      assert.ok(r.web.calls.every((u) => !u.includes("evil")));
    }
  });
  it("a new picture replaces the old one; an outage keeps it", async () => {
    const r = rig(),
      t = r.trader.address.toLowerCase() as Address,
      tag = async () => (await r.traders.profile(t)).x!.avatar,
      PIC2 = PIC.replace("/1/", "/2/");
    r.web.users.set("the_trader", { score: 1300, id: "7", avatar: PIC });
    r.web.images.set(PIC, image(JPG));
    await r.traders.maintain();
    const one = await tag();
    assert.ok(one);
    r.web.images.set(PIC, image(JPG, "", 500));
    r.advance(2 * DAY);
    await r.traders.maintain();
    assert.equal(await tag(), one);
    r.web.users.get("the_trader")!.avatar = PIC2;
    r.web.images.set(PIC2, image(Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), JPG])));
    r.advance(7 * HOUR);
    await r.traders.maintain();
    assert.notEqual(await tag(), one);
    assert.equal(r.traders.picture(t)!.type, "image/png");
  });
});

describe("in the background", () => {
  it("vault traders are refreshed every six hours, strangers forgotten after a day", async () => {
    const r = rig(),
      t = r.trader.address.toLowerCase() as Address,
      s = wallet(r),
      l = wallet(r);
    await r.traders.evaluate(s.a, free);
    await link(r, l, "alice");
    await r.traders.evaluate(l.a, free);
    await r.traders.maintain();
    const n = r.nado.pastReads;
    assert.equal(n, 3);
    await r.traders.maintain();
    assert.equal(r.nado.pastReads, n);
    r.advance(7 * HOUR);
    await r.traders.maintain();
    assert.equal(r.nado.pastReads, n + 1);
    r.advance(2 * DAY);
    await r.traders.maintain();
    assert.equal(r.db.traderData("nado", s.a), null);
    assert.ok(r.db.traderData("nado", l.a) && r.db.traderData("nado", t));
  });
  it("everything failing does not throw", async () => {
    const r = rig();
    r.nado.archiveDown = r.web.xDown = r.web.ethosDown = true;
    r.advance(3 * DAY);
    await r.traders.maintain();
  });
  it("starts and stops", async () => {
    const r = rig();
    r.traders.start();
    await r.traders.stop();
  });
});
