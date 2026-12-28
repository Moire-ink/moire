/**
 * A short run of the random trading in fuzz.ts, always the same seeds. The long one: `node test/fuzz.ts 1000
 * 1`.
 */
import assert from "node:assert/strict";
import { before, it } from "node:test";
import { setLogSink } from "../src/log.ts";
import { fuzz } from "./fuzz.ts";

before(() => setLogSink(() => undefined));

for (const [runs, first] of [
  [40, 1],
  [10, 10_145],
] as const)
  it(`random trading with stops: ${runs} runs from seed ${first}`, async (t) => {
    const bad: string[] = [],
      o = await fuzz(runs, first, (v) => bad.push(`${v.seed} ${v.what}`));
    t.diagnostic(JSON.stringify(o, (_, v) => (typeof v === "bigint" ? String(v) : v)).slice(0, 300));
    assert.deepEqual(bad, []);
    assert.ok(o.orders > runs, "it did trade");
  });
