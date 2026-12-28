import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { recoverTypedDataAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig, MAINNET_PHRASE } from "../src/config.ts";
import { KeyRing } from "../src/keys.ts";
import { log, neverLog, setLogSink } from "../src/log.ts";
import {
  APPROVAL_TYPES,
  BadRequest,
  factoryDomain,
  parseAdminAction,
  parseCancelIntent,
  parseOrderIntent,
  signVaultApproval,
} from "../src/messages.ts";
import {
  makeAppendix,
  makeNonce,
  orderDigest,
  recvTimeOf,
  signAddOrderSigner,
  signCancel,
  signCancelProducts,
  signOrder,
  subaccountOf,
} from "../src/nado/sign.ts";
import { classify, newYork, nyseEarlyClose, nyseHolidays, sessionOpen } from "../src/risk/hours.ts";
import { parseLimits } from "../src/risk/limits.ts";
import { liquidationPenaltyBps, planSlices, reductionNeeded, tightBand } from "../src/risk/unwind.ts";
import { fromNumber, ONE } from "../src/units.ts";
import { account, book, L, market, x } from "./helpers.ts";

const v = JSON.parse(readFileSync(new URL("./vectors/nado-sdk.json", import.meta.url), "utf8")) as {
  key: Hex;
  orderDigest: Hex;
  cases: {
    requestType: string;
    chainId: number;
    verifyingContract: Hex;
    values: Record<string, never>;
    signature: Hex;
  }[];
  appendix: {
    in: {
      orderExecutionType: string;
      reduceOnly?: boolean;
      builder?: { builderId: number; builderFeeRate: number };
    };
    out: string;
  }[];
};

const vec = (t: string) => {
  const c = v.cases.find((c) => c.requestType === t);
  assert.ok(c);
  return c;
};

const SECRET = "3f".repeat(16) + "a1".repeat(16);

const F = "0x1111111111111111111111111111111111111111",
  T1 = "0x2222222222222222222222222222222222222222",
  T2 = "0x3333333333333333333333333333333333333333";

describe("Nado signatures equal the official SDK's output", () => {
  const a = privateKeyToAccount(v.key),
    sender = subaccountOf("0x841fe4876763357975d60da128d8a54bb045d76a");
  it("subaccount id", () => assert.equal(sender, vec("place_order").values.sender));
  it("place_order", async () => {
    const c = vec("place_order"),
      m = c.values as unknown as Record<string, string>;
    const o = {
      sender,
      priceX18: BigInt(m.priceX18!),
      amount: BigInt(m.amount!),
      expiration: BigInt(m.expiration!),
      nonce: BigInt(m.nonce!),
      appendix: BigInt(m.appendix!),
    };
    assert.equal(orderDigest(c.chainId, 1, o), v.orderDigest);
    assert.equal(await signOrder(a, c.chainId, 1, o), c.signature);
  });
  it("cancel_orders", async () => {
    const c = vec("cancel_orders");
    assert.equal(
      await signCancel(a, c.chainId, c.verifyingContract, {
        sender,
        productIds: c.values.productIds!,
        digests: c.values.digests!,
        nonce: 1n,
      }),
      c.signature,
    );
  });
  it("cancel_product_orders", async () => {
    const c = vec("cancel_product_orders");
    assert.equal(
      await signCancelProducts(a, c.chainId, c.verifyingContract, {
        sender,
        productIds: c.values.productIds!,
        nonce: 1n,
      }),
      c.signature,
    );
  });
  it("add_order_signer", async () => {
    const c = vec("add_order_signer");
    assert.equal(
      await signAddOrderSigner(a, c.chainId, c.verifyingContract, {
        sender,
        signer: c.values.signer!,
        nonce: 1n,
      }),
      c.signature,
    );
  });
  it("appendix", () => {
    const types: Record<string, 0 | 1 | 2 | 3> = { default: 0, ioc: 1, fok: 2, post_only: 3 };
    for (const c of v.appendix)
      assert.equal(
        makeAppendix(
          types[c.in.orderExecutionType]!,
          c.in.reduceOnly ?? false,
          c.in.builder ? { id: c.in.builder.builderId, feeRate: c.in.builder.builderFeeRate } : null,
        ).toString(),
        c.out,
      );
  });
  it("appendix never carries isolated or trigger bits", () => {
    for (const t of [0, 1, 2, 3] as const)
      for (const r of [true, false])
        assert.equal(makeAppendix(t, r, { id: 65535, feeRate: 1023 }) & (0b110001n << 8n), 0n);
  });
  it("nonce carries the receive deadline, as in the docs", () => {
    assert.equal(makeNonce(1_700_000_000_050, 1000), (1_700_000_000_050n << 20n) + 1000n);
    assert.equal(recvTimeOf(makeNonce(1_700_000_000_050)), 1_700_000_000_050);
  });
});

describe("keys", () => {
  const k = new KeyRing(SECRET);
  it("same secret, same keys; anything else differs", () => {
    const base = k.trading(57073, F, T1, 0).address;
    assert.equal(
      new KeyRing(`0x${SECRET}`).trading(57073, F, T1.toUpperCase().replace("0X", "0x") as Hex, 0).address,
      base,
    );
    const others = [
      k.trading(57073, F, T1, 1),
      k.trading(57073, F, T2, 0),
      k.trading(763373, F, T1, 0),
      k.trading(57073, T2, T1, 0),
      k.setup(57073, F, T1, 0),
      k.approver(),
      k.keeper(),
    ].map((a) => a.address);
    assert.equal(new Set([base, ...others]).size, 8);
  });
  it("weak secrets are refused", () => {
    for (const s of ["", "abc", "00".repeat(32), "zz".repeat(32), "ab".repeat(31)])
      assert.throws(() => new KeyRing(s));
  });
  it("never printed", () => {
    for (const s of [JSON.stringify(k), String(k), JSON.stringify({ k })])
      assert.ok(!s.includes(SECRET.slice(0, 16)));
  });
  it("log output masks secrets by name and by value", () => {
    const lines: string[] = [];
    setLogSink((l) => lines.push(l));
    neverLog(`0x${SECRET}`);
    log.info(`oops ${SECRET}`, {
      note: `0x${SECRET}`,
      masterSecret: "whatever",
      nested: { privateKey: "0xabc" },
      big: 5n,
      err: new Error(SECRET),
    });
    setLogSink((l) => process.stdout.write(`${l}\n`));
    assert.ok(
      !lines[0]!.includes(SECRET) && !lines[0]!.includes("whatever") && !lines[0]!.includes("0xabc"),
      lines[0],
    );
  });
});

describe("vault approval", () => {
  it("recovers to the approver under the documented domain", async () => {
    const k = new KeyRing(SECRET),
      message = { trader: T1, tradingKey: T2, setupKey: F, deadline: 1_800_000_000n } as const;
    const signature = await signVaultApproval(k.approver(), 57073, F, message);
    assert.equal(
      await recoverTypedDataAddress({
        domain: factoryDomain(57073, F),
        types: APPROVAL_TYPES,
        primaryType: "VaultApproval",
        message,
        signature,
      }),
      k.approver().address,
    );
  });
});

describe("configuration", () => {
  const env = { RELAY_MASTER_SECRET: SECRET, FACTORY_ADDRESS: F, FACTORY_DEPLOY_BLOCK: "100" };
  it("dry run is the default", () => assert.equal(loadConfig(env).dryRun, true));
  it("a typo in DRY_RUN is an error, not live trading", () =>
    assert.throws(() => loadConfig({ ...env, DRY_RUN: "flase" })));
  it("live mainnet needs the second confirmation", () => {
    assert.throws(() => loadConfig({ ...env, DRY_RUN: "false" }));
    assert.equal(loadConfig({ ...env, DRY_RUN: "false", CONFIRM_MAINNET: MAINNET_PHRASE }).dryRun, false);
  });
  it("required values", () => {
    for (const k of Object.keys(env)) assert.throws(() => loadConfig({ ...env, [k]: "" }));
  });
  it("builder is optional and checked", () => {
    assert.equal(loadConfig(env).builder, null);
    assert.deepEqual(loadConfig({ ...env, BUILDER_ID: "7", BUILDER_FEE_RATE: "5" }).builder, {
      id: 7,
      feeRate: 5,
    });
    assert.throws(() => loadConfig({ ...env, BUILDER_FEE_RATE: "5" }));
  });
  it("limit overrides are strict", () => {
    assert.equal(parseLimits('{"takerBandBps":20}').takerBandBps, 20);
    for (const j of [
      '{"takerBand":20}',
      '{"takerBandBps":"20"}',
      '{"takerBandBps":-1}',
      '{"minVolume24hX18":5}',
      '{"__proto__x":1}',
    ])
      assert.throws(() => parseLimits(j));
  });
});

describe("message parsing", () => {
  const good = {
    vault: F,
    productId: 2,
    isBuy: true,
    priceX18: "1000",
    amountX18: "5",
    orderType: 1,
    reduceOnly: false,
    expiration: "1800000000",
    nonce: "1",
    deadline: "1800000000",
  };
  it("accepts strings and safe numbers", () => assert.equal(parseOrderIntent(good).priceX18, 1000n));
  for (const [k, bad] of [
    ["vault", "0x12"],
    ["productId", -1],
    ["productId", 2 ** 40],
    ["isBuy", "true"],
    ["priceX18", "1e18"],
    ["priceX18", 1.5],
    ["priceX18", (1n << 127n).toString()],
    ["amountX18", "-5"],
    ["orderType", 4],
    ["nonce", (1n << 64n).toString()],
    ["reduceOnly", undefined],
  ] as const)
    it(`refuses ${k} = ${String(bad).slice(0, 20)}`, () =>
      assert.throws(() => parseOrderIntent({ ...good, [k]: bad }), BadRequest));
  it("cancel and admin", () => {
    assert.throws(() => parseCancelIntent({ vault: F, digests: ["0x1"], nonce: 1, deadline: 1 }), BadRequest);
    assert.throws(
      () => parseAdminAction({ action: "drain", vault: F, reason: "", nonce: 1, deadline: 1 }),
      BadRequest,
    );
  });
});

describe("trading hours", () => {
  it("NYSE holidays 2026 and 2027", () => {
    assert.deepEqual(
      [...nyseHolidays(2026)].sort((a, b) => a - b),
      [101, 119, 216, 403, 525, 619, 703, 907, 1126, 1225],
    );
    assert.deepEqual(
      [...nyseHolidays(2027)].sort((a, b) => a - b),
      [101, 118, 215, 326, 531, 618, 705, 906, 1125, 1224],
    );
  });
  it("early closes", () => {
    assert.ok(nyseEarlyClose(2026, 11, 27));
    assert.ok(nyseEarlyClose(2026, 12, 24));
    assert.ok(!nyseEarlyClose(2026, 12, 23));
  });
  it("extra closed days", () => {
    const t = Date.UTC(2026, 11, 15, 16);
    assert.ok(sessionOpen("us_equity", t));
    assert.ok(!sessionOpen("us_equity", t, ["2026-12-15"]));
  });
  it("commodities: Sunday evening to Friday, daily break", () => {
    const o = (d: number, h: number, m = 0) => sessionOpen("commodity", Date.UTC(2026, 11, d, h, m));
    assert.deepEqual(
      [o(20, 22), o(20, 23, 30), o(15, 16), o(15, 22, 30), o(18, 21, 30), o(18, 22), o(19, 12)],
      [false, true, true, false, true, false, false],
    );
  });
  it("New York clock", () =>
    assert.deepEqual(newYork(Date.UTC(2026, 0, 1, 4, 59)), {
      y: 2025,
      m: 12,
      d: 31,
      dow: 3,
      minutes: 23 * 60 + 59,
    }));
  it("classification is by allowlist", () => {
    assert.equal(classify("BTC-PERP", { primary: "stork" }), "crypto");
    assert.equal(classify("AAPL-PERP", { primary: "pyth", weekend: "median_exchanges" }), "us_equity");
    for (const [s, f] of [
      ["NEWCO-PERP", { primary: "pyth", weekend: "median_exchanges" }],
      ["PENG-PERP", { primary: "pyth", weekend: "internalized_ema" }],
      ["X-PERP", null],
      ["PONS-PERP", { primary: "median_exchanges" }],
    ] as const)
      assert.equal(classify(s, f), "unsupported");
  });
});

describe("relay-driven reductions", () => {
  const m = new Map([[2, market()]]),
    b = new Map([[2, book()]]);
  const pos = (n: number, over = {}) =>
    account({ positions: [{ productId: 2, amountX18: x(n), vQuoteX18: x(-n * 1000) }], ...over });
  const plan = (band = 30, roomX18: bigint | null = null) => ({ band: () => band, roomX18, tightBps: 10 });
  it("nothing owed, healthy: nothing to do", () => assert.equal(reductionNeeded(pos(20), m, 0n, 300, L), 0n));
  it("frees enough margin for a withdrawal, plus 1%", () => {
    // short by 10,100 - 9,000 = 1,100; this market needs 6% initial margin, so about $18,333 must be closed
    const need = reductionNeeded(pos(20, { withdrawableX18: x(9_000) }), m, x(10_000), 300, L);
    assert.ok(need > x(18_333) && need < x(18_334), String(need));
  });
  it("leverage must hold for those who stay, even if the cash is there", () =>
    assert.equal(reductionNeeded(pos(40), m, x(10_000), 300, L), x(10_000)));
  it("deleverages before liquidation", () =>
    assert.ok(
      reductionNeeded(pos(100, { equityX18: x(4_000), maintHealthX18: x(1_000) }), m, 0n, 300, L) > 0n,
    ));
  it("slices are reduce-side, inside the band, and limited by depth", () => {
    const [s] = planSlices(pos(100), m, b, x(1e9), plan(), L);
    assert.ok(s);
    assert.equal(s.isBuy, false);
    assert.ok(s.priceX18 >= x(997));
    assert.equal(s.amountX18 % market().sizeIncrementX18, 0n);
    assert.ok(s.amountX18 <= x(100));
    const [t] = planSlices(pos(100), m, new Map([[2, book(1000, 20_000)]]), x(1e9), plan(), L);
    assert.ok(t!.amountX18 < x(35));
  });
  it("shorts are bought back", () => {
    const [s] = planSlices(pos(-10), m, b, x(1e9), plan(), L);
    assert.equal(s!.isBuy, true);
    assert.equal(s!.amountX18, x(10));
    assert.ok(s!.priceX18 <= x(1003));
  });
  it("never leaves dust below Nado's minimum", () => {
    const [s] = planSlices(pos(10), m, b, x(9_950), plan(), L);
    assert.equal(s!.amountX18, x(10));
  });
  it("nobody within the band: a small order at its edge asks, and never beyond it", () => {
    const far = new Map([[2, { ...book(), bids: [[x(988), x(100)] as const] }]]);
    // The mid (994) counts only as far as the oracle's own neighbourhood; a sale is priced from the higher of
    // the two.
    const [s] = planSlices(pos(10), m, far, x(1e9), plan(30), L);
    assert.equal(s!.priceX18, x(997));
    assert.equal(s!.amountX18, x(1));
    assert.equal(planSlices(pos(10), m, far, x(1e9), plan(150), L)[0]!.priceX18, x(988));
  });
  it("what is left of the cost cap limits the slice; with nothing left it goes on at the tight band", () => {
    const far = new Map([
      [2, { ...book(), bids: [[x(998), x(500)] as const], asks: [[x(1000), x(500)] as const] }],
    ]);
    const [s] = planSlices(pos(10), m, far, x(1e9), plan(30, x(4)), L);
    assert.equal(s!.amountX18, x(2));
    assert.equal(s!.capped, false); // 2 below the oracle each
    const [t] = planSlices(pos(10), m, far, x(1e9), plan(30, 0n), L);
    assert.equal(t!.capped, true);
    assert.equal(t!.priceX18, x(999));
  });
  it("the tight band shrinks with leverage, so closing everything at it costs at most the daily cap", () => {
    assert.equal(tightBand(pos(100), m, L), 10);
    assert.equal(tightBand(pos(800), m, L), 2.5);
    assert.equal(tightBand(account(), m, L), 10);
  });
  it("an exchange-side penalty is the floor of an emergency price", () => {
    assert.equal(liquidationPenaltyBps(market(), true), 60);
    assert.equal(liquidationPenaltyBps(market({ longWeightMaintX18: x(0.99) }), true), 50);
  });
});

it("fromNumber is exact for API figures", () => {
  assert.equal(fromNumber(3441708.5), (34417085n * ONE) / 10n);
  assert.equal(fromNumber(-0.25), -ONE / 4n);
  assert.throws(() => fromNumber(NaN));
});
