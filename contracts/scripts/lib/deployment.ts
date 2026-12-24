import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Address } from "viem";

/** What the scripts write down. Addresses are saved one by one, the moment each contract exists. */
export interface Deployment {
  chainId: number;
  /** Made on a local fork. Never mixed with the live network. */
  rehearsal?: boolean;
  /** false until the launch has passed its own checks. */
  complete?: boolean;
  admin: Address;
  levelManager: Address;
  factory: Address;
  [other: string]: unknown;
}

export const DEFAULT_FILE = "deployments/ink.json";
const samePath = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

/** An environment variable: undefined if it is not set, an error if it is set to nothing. */
export function optional(name: string): string | undefined {
  const value = process.env[name]?.trim();
  if (value === "") throw new Error(`${name} is empty: give it a value or remove it`);
  return value;
}
export function required(name: string): string {
  const value = optional(name);
  if (value === undefined) throw new Error(`${name} is not set`);
  return value;
}
/** Digits only: Number("") is 0 and Number("0x10") is 16, neither of which anybody means. */
export function whole(name: string, fallback: number, min: number, max: number): number {
  const text = optional(name) ?? String(fallback);
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${text}"`);
  return value;
}

/**
 * Public RPCs answer from several nodes, and some are a few blocks behind. Waits until `ready` has held `times` times in a row, so that what was
 * just sent is there for the reads that follow. Gives up after about a minute; the check that comes next then says what is wrong.
 */
export async function settled(client: any, ready: () => Promise<boolean>, times = 6): Promise<void> {
  if ((await isRehearsal(client, undefined))) return;
  for (let row = 0, i = 0; row < times && i < 60; i++) {
    row = (await ready().catch(() => false)) ? row + 1 : 0;
    await new Promise((r) => setTimeout(r, row ? 250 : 1_000));
  }
}

export const isLocal = (url: string | undefined) => !!url && /^(localhost|127\..*|0\.0\.0\.0|\[?::1\]?)$/i.test(new URL(url).hostname);

/** True for a node that simulates the chain: a local address, or a client that says it is a test node. */
export async function isRehearsal(client: any, url: string | undefined): Promise<boolean> {
  if (isLocal(url)) return true;
  const version = await client.request({ method: "web3_clientVersion" }).catch(() => "");
  return /hardhat|anvil|ganache|tenderly/i.test(String(version));
}

/** A rehearsal must name its own file, so that it can neither block nor pass for the real thing. */
export function deploymentFile(rehearsal: boolean): string {
  const file = optional("DEPLOYMENT_FILE");
  if (rehearsal && (file === undefined || samePath(file, DEFAULT_FILE)))
    throw new Error(`This is a local fork: set DEPLOYMENT_FILE to a file of its own, not ${DEFAULT_FILE}`);
  return file ?? DEFAULT_FILE;
}

export function readDeployment(file: string, rehearsal: boolean): Deployment | undefined {
  if (!existsSync(file)) return undefined;
  const d: Deployment = JSON.parse(readFileSync(file, "utf8"));
  if ((d.rehearsal ?? false) !== rehearsal)
    throw new Error(`${file} was written ${d.rehearsal ? "by a rehearsal on a fork" : "on the live network"}: use another DEPLOYMENT_FILE`);
  return d;
}

/** Adds to the file, creating it if needed. What is already written never changes, except `complete`. */
export function writeDeployment(file: string, added: Record<string, unknown>) {
  const old = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  mkdirSync(dirname(file), { recursive: true });
  // Whole or not at all, should the process die here
  writeFileSync(`${file}.tmp`, JSON.stringify(merge(old, added, file), null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

function merge(old: any, added: any, where: string): any {
  const result = { ...old };
  for (const [key, value] of Object.entries(added)) {
    const before = result[key];
    const isObject = (x: unknown) => typeof x === "object" && x !== null && !Array.isArray(x);
    if (isObject(before) && isObject(value)) result[key] = merge(before, value, `${where} ${key}`);
    else if (before !== undefined && !(key === "complete" && before === false) && JSON.stringify(before) !== JSON.stringify(value))
      throw new Error(`${where} already says ${key} = ${JSON.stringify(before)}, not ${JSON.stringify(value)}. Nothing was overwritten; move the file away to start anew`);
    else result[key] = value;
  }
  return result;
}
