import {
  createEgressPolicy,
  createEgressFetch,
  createPinnedHttpsTransport,
  resolvePublicDns,
  type EgressTransport,
  type EgressResolver,
} from "@absolutejs/egress";
import type { InvoiceDestination, InvoiceRoute } from "./delivery";
import { text } from "./validate";
export type HttpsInvoiceOptions = InvoiceRoute & {
  endpoint: string;
  token: () => Promise<string> | string;
};
export function createHttpsInvoiceDestination(
  options: HttpsInvoiceOptions,
): InvoiceDestination {
  return httpsDestination(
    options,
    resolvePublicDns,
    createPinnedHttpsTransport({ maxResponseBytes: 16384 }),
  );
}
// Tests supply a synthetic pinned transport. The public factory owns DNS and TLS.
export function httpsDestination(
  options: HttpsInvoiceOptions,
  resolver: EgressResolver,
  transport: EgressTransport,
): InvoiceDestination {
  const { endpoint, token, id, mode, kind, account } = options;
  text(endpoint);
  if (!URL.canParse(endpoint) || typeof token !== "function")
    throw Error("Invalid invoice endpoint or credentials");
  const url = new URL(endpoint);
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    endpoint.includes("?") ||
    endpoint.includes("#")
  )
    throw Error(
      "Use a fixed HTTPS endpoint on port 443 without credentials, query or fragment",
    );
  const binding = JSON.stringify([account, url.href]);
  const send = async (
    op: "submit" | "lookup",
    key: string,
    body: string | undefined,
    signal: AbortSignal,
  ) => {
    try {
      const secret = await token();
      if (typeof secret !== "string" || !/^[\x21-\x7e]+$/.test(secret))
        throw Error();
      const call = createEgressFetch({
        policy: createEgressPolicy({
          allowedHosts: [url.hostname],
          allowedMethods: ["POST", "GET"],
          resolver,
        }),
        transport,
        maxRedirects: 0,
        maxResponseBytes: 16384,
        maxRequestBytes: 1048576,
        credentials: () => ({ authorization: "Bearer " + secret }),
      });
      const res = await call(url, {
        method: op === "submit" ? "POST" : "GET",
        signal,
        headers: {
          "content-type": "application/json",
          "idempotency-key": key,
          "cache-control": "no-store",
        },
        body,
      });
      if (!res.ok) throw Error();
      const result: unknown = await res.json();
      if (JSON.stringify(result).includes(secret)) throw Error();
      return result;
    } catch {
      throw Error("Invoice endpoint did not confirm operation");
    }
  };
  return {
    id,
    mode,
    kind,
    account,
    binding,
    ...(kind === "collect" ? { minorDigits: options.minorDigits } : {}),
    submit: ({ key, body, signal }) => send("submit", key, body, signal),
    lookup: ({ key, signal }) => send("lookup", key, undefined, signal),
  } as InvoiceDestination;
}
