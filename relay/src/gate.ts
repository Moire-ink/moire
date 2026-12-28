/** What the relay thinks of a vault, from its flags and what the keeper saw last; asks nobody. */
import type { VaultRow } from "./db.ts";
import type { VaultCache, Service } from "./service.ts";

export interface Why {
  code: string;
  message: string;
}

export const SIGNER: Why = {
  code: "UNEXPECTED_SIGNER",
  message: "Nado lists a signer for this vault that the relay did not create; do not deposit",
};

/** How old the last look at a vault may be. */
const RECENT_MS = 120_000;

/** Whether the website may offer deposits. Fails closed: no recent look at the vault means no. */
export function depositGate(
  s: Service,
  a: string,
): { refuseDeposits: boolean; refuseDepositsReasons: Why[] } {
  const v = s.vault(a),
    c = s.cache.get(a),
    why: Why[] = [];
  if (c?.unexpectedSigner || v.setupStep === "error") why.push(SIGNER);
  if (!c || s.now() - c.checkedMs > RECENT_MS)
    why.push({ code: "STATE_UNKNOWN", message: "The relay has not been able to check this vault recently" });
  if (c && c.snapshot.status !== "Active")
    why.push({ code: "VAULT_NOT_ACTIVE", message: `Vault status is ${c.snapshot.status}` });
  // Trading is stopped or somebody is suspected of draining it: new money has no business there.
  if (s.killSwitch().active) why.push({ code: "KILL_SWITCH", message: "The platform has stopped trading" });
  why.push(...flagged(v));
  if (c?.hasIsolated) why.push(ISOLATED);
  if (c?.settleFailing)
    why.push({ code: "SETTLE_FAILING", message: "The vault cannot be settled at the moment" });
  return { refuseDeposits: why.length > 0, refuseDepositsReasons: why };
}

export const ISOLATED: Why = {
  code: "ISOLATED_POSITION",
  message: "The vault holds an isolated position, which the relay cannot manage",
};

/** Reasons that stay in the database until somebody clears them. */
export const flagged = (v: VaultRow): Why[] => [
  ...(v.adminHalt ? [{ code: "ADMIN_HALT", message: "The platform has stopped this vault" }] : []),
  ...(v.cpFlag
    ? [{ code: "COUNTERPARTY", message: "Trading was stopped: losses went to a small group of wallets" }]
    : []),
  ...(v.foreignFlag
    ? [{ code: "NOT_TRADED_FROM_RELAY", message: "Orders or trades were seen that this relay did not make" }]
    : []),
];

/** From flags and cached facts only, without asking Nado. The vault page has the full answer. */
export function cheapMode(s: Service, a: string): string | null {
  const v = s.vault(a),
    c: VaultCache | undefined = s.cache.get(a);
  if (s.killSwitch().active || v.adminHalt || v.cpFlag || c?.unexpectedSigner) return "halted";
  if (!c) return null;
  if (c.snapshot.status === "Setup" || c.snapshot.status === "Closed") return "halted";
  return c.snapshot.status === "Closing" ||
    v.foreignFlag ||
    c.hasIsolated ||
    c.fillsUnconfirmed ||
    c.settleFailing ||
    s.archiveDown()
    ? "reduce_only"
    : "normal";
}
