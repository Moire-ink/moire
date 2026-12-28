import type { Address } from "viem";
import { InkChain } from "./chain.ts";
import type { Config } from "./config.ts";
import { Db } from "./db.ts";
import { Feed } from "./feed.ts";
import { Api } from "./http.ts";
import { Indexer, type LogNode } from "./indexer.ts";
import { Keeper } from "./keeper.ts";
import { KeyRing } from "./keys.ts";
import { Live } from "./live.ts";
import { MarketData } from "./market.ts";
import { NadoClient } from "./nado/client.ts";
import { NadoStream } from "./nado/stream.ts";
import { PublicApis } from "./public-apis.ts";
import { Service } from "./service.ts";
import { Sessions } from "./sessions.ts";
import { Traders } from "./traders.ts";
import { Standing } from "./standing.ts";
import { Triggers } from "./triggers.ts";

/** Wires the real parts together. Starts nothing. */
export function buildApp(cfg: Config) {
  const db = new Db(cfg.dbPath),
    keys = new KeyRing(cfg.masterSecret);
  // One database belongs to one deployment and one secret; mixing them up would send orders with wrong keys.
  const identity = `${cfg.chainId}:${cfg.factory}:${keys.fingerprint()}:${cfg.dryRun ? "dry" : "live"}`,
    stored = db.kv("identity");
  if (stored && stored !== identity) {
    db.close();
    throw new Error(
      `Database ${cfg.dbPath} belongs to a different deployment, secret or DRY_RUN mode (${stored}). Use another DB_PATH.`,
    );
  }
  db.setKv("identity", identity);
  const nado = new NadoClient({ gateway: cfg.gateway, archive: cfg.archive, canExecute: !cfg.dryRun });
  const chain = new InkChain({
    chainId: cfg.chainId,
    rpcUrls: cfg.rpcUrls,
    factory: cfg.factory,
    keeper: keys.keeper(),
    db,
    dryRun: cfg.dryRun,
  });
  const nodes: LogNode[] = chain.nodes.map((n) => ({
    name: new URL(n.url).hostname,
    logRange: n.logRange,
    head: () => n.client.getBlockNumber({ cacheTime: 0 }),
    logs: (address: Address[], fromBlock: bigint, toBlock: bigint) =>
      n.client.getLogs({ address, fromBlock, toBlock }),
    blockTime: async (blockNumber: bigint) => Number((await n.client.getBlock({ blockNumber })).timestamp),
  }));
  let service: Service;
  const indexer = new Indexer({
    db,
    nodes,
    factory: cfg.factory,
    levelManager: chain.levelManager,
    from: cfg.deployBlock,
    onVault: (v) => service.registerVault(v),
    extras: { boosts: cfg.boosts },
  });
  service = new Service({
    cfg,
    db,
    keys,
    nado,
    market: new MarketData(
      nado,
      Date.now,
      { load: () => db.kv("symbols"), save: (t) => db.setKv("symbols", t) },
      {
        line: { volumeX18: cfg.limits.smallVolumeX18, marginBps: cfg.limits.smallVolumeMarginBps },
        saved: { load: () => db.kv("volumes"), save: (t) => db.setKv("volumes", t) },
      },
    ),
    chain,
    syncIndex: async () => {
      await indexer.sync();
      if (BigInt(indexer.headBlock) - indexer.cursor() > 100n)
        throw new Error("the indexer is still catching up");
    },
  });
  const traders = new Traders(service, new PublicApis({ ethosClient: cfg.ethosClient }));
  new Sessions(service);
  const triggers = new Triggers(service),
    standing = new Standing(service),
    live = cfg.warm ? new Live(service, new NadoStream(cfg.streamUrl, Date.now)) : null,
    feed = new Feed(service),
    keeper = new Keeper(service, indexer);
  return {
    cfg,
    db,
    keys,
    nado,
    chain,
    indexer,
    service,
    keeper,
    traders,
    triggers,
    standing,
    live,
    feed,
    api: new Api(service, keeper, indexer, traders, feed),
  };
}
