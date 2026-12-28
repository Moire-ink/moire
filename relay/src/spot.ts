/**
 * Tokens nobody asked for. Anyone can put for example WETH into a vault's account at Nado; vaults trade perps
 * only, so it would lie there, and a closing vault with it would never count as empty. The relay sells it,
 * and only the relay: there is no message a trader could sign for this, and the engine goes on refusing every
 * spot order.
 *
 * Always a sale of at most what is there, reduce-only, at once or not at all, and marked so that Nado refuses
 * it rather than lend anything. These sales are kept apart from the vault's orders and fills: they are no
 * trades of the vault, use up none of its limits and say nothing about its trader.
 */
import type { Hex } from "viem";
import type { VaultRow } from "./db.ts";
import { errText, log } from "./log.ts";
import { NadoError } from "./nado/client.ts";
import {
  makeAppendix,
  makeNonce,
  orderDigest,
  signOrder,
  subaccountOf,
  type NadoOrder,
} from "./nado/sign.ts";
import { bookMid } from "./risk/engine.ts";
import { OrderType } from "./risk/types.ts";
import { planSlices } from "./risk/unwind.ts";
import type { Context, Service } from "./service.ts";
import { mul, ONE, roundDown } from "./units.ts";

/**
 * Worth less than this it does not keep a vault from closing: the contract allows for a haircut of 1 USDT0.
 */
const WORTH = ONE;

const REFUSED_MS = 3_600_000,
  LOOK_MS = 60_000,
  RECV_MS = 5000;

interface Sale {
  step: number;
  misses: number;
  since: number;
  /** The next one, not before. */
  next: number;
  /** What was there when the last one was sent, and how much of it was for sale. */
  before: bigint;
  size: bigint;
}

export class SpotSales {
  private readonly s: Service;
  private readonly sales = new Map<string, Sale>();

  constructor(s: Service) {
    this.s = s;
  }

  /** Caller holds the vault's lock; `ctx` has just been read. Never throws: exits do not wait for this. */
  async run(v: VaultRow, ctx: Context): Promise<void> {
    if (ctx.controls.unexpectedSigner || (ctx.vault.status !== "Active" && ctx.vault.status !== "Closing"))
      return;
    for (const b of ctx.account.spot ?? []) {
      if (b.amountX18 <= 0n) continue;
      try {
        await this.sell(v, b.productId, b.amountX18, ctx.account.timeMs);
      } catch (e) {
        log.warn("a spot balance could not be sold", {
          vault: v.address,
          productId: b.productId,
          error: errText(e).slice(0, 300),
        });
      }
    }
  }

  private async sell(v: VaultRow, id: number, balance: bigint, readMs: number): Promise<void> {
    const { s } = this,
      l = s.cfg.limits,
      now = s.now(),
      key = `${v.address}:${id}`,
      last = s.db.lastSpotSale(v.address, id);
    const u = this.sales.get(key) ?? { step: 0, misses: 0, since: now, next: 0, before: 0n, size: 0n };
    // One at a time: the last one must have been filled or lapsed before this balance was read.
    if (now < u.next || (last !== null && readMs < last + RECV_MS + 1000)) return;
    const wait = (ms: number): void => {
      this.sales.set(key, { ...u, next: now + ms });
    };
    if (u.size > 0n) {
      if ((u.before - balance) * 10n >= u.size) {
        u.misses = 0;
        u.step = Math.max(0, u.step - 1);
        u.since = now;
      } else u.misses++;
      u.size = 0n;
      const top = Math.ceil(l.unwindMaxBandBps / l.unwindBandBps) - 1;
      if (
        u.step < top &&
        u.misses >= l.unwindMissesPerStep &&
        now - u.since >= l.unwindWidenEverySec * 1000
      ) {
        u.step++;
        u.misses = 0;
        u.since = now;
      }
    }
    wait(LOOK_MS);
    const m = await s.market.spot(id),
      stuck = (why: string): void => {
        wait(REFUSED_MS);
        if (
          s.db.alert(
            Math.floor(now / 1000),
            v.address,
            "SPOT_NOT_SOLD",
            `The vault holds ${m?.symbol ?? `product ${id}`} at Nado that somebody sent there, and it could not be sold: ${why}`,
          )
        )
          log.warn("a spot balance could not be sold", { vault: v.address, productId: id, why });
      };
    if (!m) return stuck("Nado does not list this market");
    if (mul(balance, m.oracleX18) <= WORTH) return;
    if (m.tradingStatus !== "live" && !m.tradingStatus.endsWith("reduce_only"))
      return stuck(`the market is ${m.tradingStatus}`);
    if (now - m.oracleTimeMs > l.maxOracleAgeMs) return; // no price that is confirmed: next time
    const book = await s.market.book(id),
      size = roundDown(balance, m.sizeIncrementX18);
    if (size <= 0n) return;
    if (bookMid(book) === null) return stuck("its order book is empty on one side");
    const band = Math.min(l.unwindBandBps * (1 + u.step), l.unwindMaxBandBps);
    const [slice] = planSlices(
      {
        timeMs: now,
        equityX18: 0n,
        maintHealthX18: 0n,
        initHealthX18: 0n,
        withdrawableX18: 0n,
        positions: [{ productId: id, amountX18: size, vQuoteX18: 0n }],
        openOrders: [],
        hasIsolated: false,
      },
      new Map([[id, m]]),
      new Map([[id, book]]),
      mul(size, m.oracleX18) * 2n,
      { band: () => band, roomX18: null, tightBps: l.unwindTightBandBps },
      l,
    );
    if (!slice || slice.isBuy || slice.amountX18 <= 0n || slice.amountX18 > balance) return;
    if (s.cfg.dryRun) {
      log.info("dry run: would sell a spot balance", { vault: v.address, slice });
      return;
    }

    const account = s.tradingAccount(v),
      chain = s.cfg.chainId;
    if (account.address.toLowerCase() !== v.tradingKey)
      throw new Error("derived key does not match the vault's trading key");
    const o: NadoOrder = {
      sender: subaccountOf(v.address),
      priceX18: slice.priceX18,
      amount: -slice.amountX18,
      expiration: BigInt(Math.floor(now / 1000) + 60),
      nonce: makeNonce(now + RECV_MS),
      appendix: makeAppendix(OrderType.IOC, true, null),
    };
    const digest: Hex = orderDigest(chain, id, o),
      signature = await signOrder(account, chain, id, o);
    // On disk before it is sent: its fill must be recognised as ours whatever happens.
    s.db.addSpotSale({
      digest,
      vault: v.address,
      productId: id,
      amountX18: slice.amountX18,
      priceX18: slice.priceX18,
      createdMs: now,
    });
    this.sales.set(key, {
      ...u,
      next: now + l.unwindSliceGapSec * 1000,
      before: balance,
      size: slice.amountX18,
    });
    log.info("selling a spot balance", {
      vault: v.address,
      productId: id,
      amount: slice.amountX18,
      price: slice.priceX18,
      digest,
    });
    try {
      await s.nado.placeOrder(id, o, signature, true);
      s.db.alert(
        Math.floor(now / 1000),
        v.address,
        "SPOT_SOLD",
        `Somebody sent ${m.symbol} to the vault's account at Nado; the relay sells it for USDT0`,
      );
    } catch (e) {
      if (e instanceof NadoError && e.definite) stuck(e.message.slice(0, 200));
      else
        log.warn("the outcome of a spot sale is unknown; the balance will tell", {
          vault: v.address,
          digest,
          error: errText(e),
        });
    } finally {
      s.live?.sent(v.address);
    }
  }
}
