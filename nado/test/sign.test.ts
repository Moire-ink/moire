import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { makeAppendix, makeNonce, orderDigest, recvTimeOf, signAddOrderSigner, signCancel, signCancelProducts, signOrder, subaccountOf } from "../src/nado/sign.ts";

// The key in the vectors file was made for this test only and holds nothing. The messages are the examples of the Nado docs.
const v = JSON.parse(readFileSync(new URL("./vectors/nado-sdk.json", import.meta.url), "utf8")) as { key: Hex; orderDigest: Hex; cases: { requestType: string; chainId: number; verifyingContract: Hex; values: Record<string, never>; signature: Hex }[]; appendix: { in: { orderExecutionType: string; reduceOnly?: boolean; builder?: { builderId: number; builderFeeRate: number } }; out: string }[] };
const vec = (t: string) => { const c = v.cases.find((c) => c.requestType === t); assert.ok(c); return c; };

describe("Nado signatures equal the official SDK's output", () => {
  const a = privateKeyToAccount(v.key), sender = subaccountOf("0x841fe4876763357975d60da128d8a54bb045d76a");
  it("subaccount id", () => assert.equal(sender, vec("place_order").values.sender));
  it("place_order", async () => {
    const c = vec("place_order"), m = c.values as unknown as Record<string, string>;
    const o = { sender, priceX18: BigInt(m.priceX18!), amount: BigInt(m.amount!), expiration: BigInt(m.expiration!), nonce: BigInt(m.nonce!), appendix: BigInt(m.appendix!) };
    assert.equal(orderDigest(c.chainId, 1, o), v.orderDigest);
    assert.equal(await signOrder(a, c.chainId, 1, o), c.signature);
  });
  it("cancel_orders", async () => { const c = vec("cancel_orders"); assert.equal(await signCancel(a, c.chainId, c.verifyingContract, { sender, productIds: c.values.productIds!, digests: c.values.digests!, nonce: 1n }), c.signature); });
  it("cancel_product_orders", async () => { const c = vec("cancel_product_orders"); assert.equal(await signCancelProducts(a, c.chainId, c.verifyingContract, { sender, productIds: c.values.productIds!, nonce: 1n }), c.signature); });
  it("add_order_signer", async () => { const c = vec("add_order_signer"); assert.equal(await signAddOrderSigner(a, c.chainId, c.verifyingContract, { sender, signer: c.values.signer!, nonce: 1n }), c.signature); });
  it("appendix", () => {
    const types: Record<string, 0 | 1 | 2 | 3> = { default: 0, ioc: 1, fok: 2, post_only: 3 };
    for (const c of v.appendix) assert.equal(makeAppendix(types[c.in.orderExecutionType]!, c.in.reduceOnly ?? false, c.in.builder ? { id: c.in.builder.builderId, feeRate: c.in.builder.builderFeeRate } : null).toString(), c.out);
  });
  it("appendix never carries isolated or trigger bits", () => { for (const t of [0, 1, 2, 3] as const) for (const r of [true, false]) assert.equal(makeAppendix(t, r, { id: 65535, feeRate: 1023 }) & (0b110001n << 8n), 0n); });
  it("a digest from live mainnet history (BTC-PERP, 2026-12-22)", () => assert.equal(orderDigest(57073, 2, { sender: "0x1ccefc7ac266858840ffb0a206c1f1da30fe98fd64656661756c740000000000", priceX18: 45033000000000000000000n, amount: 174750000000000000n, expiration: 4294967295n, nonce: 1885299011128023550n, appendix: 1537n }), "0x28484ac38a780c723c9e5daf3e7b4c8adb6aa93ee6ed4b52592705dd4d8a58ce"));
  it("nonce carries the receive deadline, as in the docs", () => { assert.equal(makeNonce(1_700_000_000_050, 1000), (1_700_000_000_050n << 20n) + 1000n); assert.equal(recvTimeOf(makeNonce(1_700_000_000_050)), 1_700_000_000_050); });
});
