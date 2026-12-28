/** Prints the public addresses the owner must configure. Never prints keys. */
import { KeyRing } from "./keys.ts";

const secret = process.env.RELAY_MASTER_SECRET;

if (!secret) {
  console.error("RELAY_MASTER_SECRET is not set");
  process.exit(1);
}

const k = new KeyRing(secret);

console.log(
  JSON.stringify(
    { approver: k.approver().address, keeper: k.keeper().address, secretFingerprint: k.fingerprint() },
    null,
    2,
  ),
);
