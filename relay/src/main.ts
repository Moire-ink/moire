import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { errText, log } from "./log.ts";

const STOP_MS = 30_000;

try {
  const app = buildApp(loadConfig(process.env)),
    { cfg } = app;
  const endpoint = await app.service.nadoEndpoint(); // also proves the gateway serves the configured chain
  log.info("relay starting", {
    chainId: cfg.chainId,
    factory: cfg.factory,
    dryRun: cfg.dryRun,
    nadoEndpoint: endpoint,
    approver: app.keys.approver().address,
    keeper: app.keys.keeper().address,
    killSwitch: app.service.killSwitch().active,
  });
  const server = app.api.server();
  server.listen(cfg.port, cfg.host, () => log.info("listening", { host: cfg.host, port: cfg.port }));
  if (cfg.devSkipTraderChecks) log.warn("DEV_SKIP_TRADER_CHECKS: every wallet may open a vault");
  app.keeper.start((why) => {
    log.error("the keeper cannot do its work; ending the process so that it is started anew", { why });
    void stop("keeper", 1);
  });
  app.traders.start();
  app.live?.start();
  app.triggers.start();
  app.standing.start();
  app.feed.start();
  let closing = false;
  const stop = async (signal: string, code = 0): Promise<void> => {
    if (closing) return;
    closing = true;
    // Whatever keeps the parts from ending must not keep the process.
    setTimeout(() => process.exit(code || 1), STOP_MS).unref();
    log.info("stopping", { signal });
    try {
      app.feed.stop();
      server.close();
      await app.triggers.stop();
      await app.standing.stop();
      app.live?.stop();
      await app.keeper.stop();
      await app.traders.stop();
      app.db.close();
    } catch (e) {
      log.error("not everything could be stopped", { error: errText(e) });
    }
    process.exit(code);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("unhandledRejection", (e) => log.error("unhandled rejection", { error: errText(e) }));
} catch (e) {
  log.error("relay did not start", { error: errText(e) });
  process.exit(1);
}
