/**
 * The little of fetch() that the Nado client uses, over connections that stay open. Node's own fetch closes
 * an idle connection after four seconds, and a new one costs two or three round trips before an order can
 * even leave.
 */
import { request as http, Agent as HttpAgent } from "node:http";
import { request as https, Agent as HttpsAgent } from "node:https";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

const MAX_BYTES = 20_000_000;

const options = {
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxFreeSockets: 8,
  scheduling: "lifo",
  timeout: 60_000,
} as const;

const agents = { "http:": new HttpAgent(options), "https:": new HttpsAgent(options) };
const unzip = promisify(gunzip);

export const keepAliveFetch = (async (
  input: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> => {
  const url = new URL(String(input)),
    secure = url.protocol === "https:",
    body = init.body === undefined ? null : Buffer.from(String(init.body));
  if (!secure && url.protocol !== "http:") throw new Error("unsupported protocol");
  const once = (retry: boolean): Promise<Response> =>
    new Promise((resolve, reject) => {
      const q = (secure ? https : http)(
        url,
        {
          method: init.method ?? "GET",
          agent: agents[secure ? "https:" : "http:"],
          signal: init.signal ?? undefined,
          headers: {
            ...(init.headers as Record<string, string>),
            "accept-encoding": "gzip",
            ...(body && { "content-length": body.length }),
          },
        },
        (r) => {
          const parts: Buffer[] = [];
          let size = 0;
          // Nobody redirects these endpoints; a redirect would send signed orders somewhere else.
          if (r.statusCode! >= 300 && r.statusCode! < 400) {
            r.destroy();
            return reject(new Error("unexpected redirect"));
          }
          r.on("data", (c: Buffer) => {
            size += c.length;
            if (size > MAX_BYTES) {
              r.destroy();
              reject(new Error("answer is too large"));
            } else parts.push(c);
          });
          r.on("error", reject);
          r.on("end", () => {
            const raw = Buffer.concat(parts),
              zipped = r.headers["content-encoding"] === "gzip";
            (zipped ? unzip(raw, { maxOutputLength: MAX_BYTES }) : Promise.resolve(raw)).then(
              (b) => resolve(new Response(new Uint8Array(b), { status: r.statusCode! })),
              reject,
            );
          });
        },
      );
      // The server may close an idle connection just as we use it. A question can be asked again; whether an
      // order arrived is not for us to guess here.
      q.on("error", (e: NodeJS.ErrnoException) => {
        retry && q.reusedSocket && (e.code === "ECONNRESET" || e.code === "EPIPE")
          ? once(false).then(resolve, reject)
          : reject(e);
      });
      q.end(body ?? undefined);
    });
  return once(!url.pathname.endsWith("/execute"));
}) as typeof fetch;
