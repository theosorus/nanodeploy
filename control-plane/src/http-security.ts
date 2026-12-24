import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Context } from "hono";

// Same function as in gate/src/ratelimit.ts: the two services share no code.
// One IPv6 subscriber holds at least a /64, so 2^64 addresses: counting each
// would be no limit at all. IPv4 addresses, mapped ones included, stay whole.
export function addressKey(address: string): string {
  const ip = address.replace(/%.*$/, "");
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    return groups.slice(6).flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255]).join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

export function requestBudget(maximum: number, windowMs: number) {
  const buckets = new Map<string, { count: number; until: number }>();
  return (key: string) => {
    const now = Date.now();
    const bucket = buckets.get(key);
    if (!bucket || bucket.until <= now) {
      if (!buckets.has(key) && buckets.size >= 10_000) buckets.delete(buckets.keys().next().value!);
      buckets.set(key, { count: 1, until: now + windowMs });
      return 0;
    }
    if (bucket.count >= maximum) return Math.max(1, Math.ceil((bucket.until - now) / 1000));
    bucket.count++;
    return 0;
  };
}

export function sameConsoleOrigin(c: Context) {
  const site = c.req.header("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = c.req.header("origin");
  const scheme = process.env.PUBLIC_SCHEME === "http" ? "http" : "https";
  const port = process.env.PUBLIC_PORT ? `:${process.env.PUBLIC_PORT}` : "";
  const expected = `${scheme}://deploy.${process.env.APPS_DOMAIN}${port}`;
  // Cookie callers must prove the origin even when Fetch Metadata is absent.
  // Token callers are exempt in the authentication middleware.
  return origin ? origin === new URL(expected).origin : site === "same-origin";
}

export function consoleCsp(html: string, forgeOrigin: string) {
  const hashes = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
    .filter((m) => m[1].trim())
    .map((m) => `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`);
  return `default-src 'self'; script-src 'self' ${hashes.join(" ")}; style-src 'self' 'unsafe-inline'; ` +
    `img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; ` +
    `frame-ancestors 'none'; form-action 'self' ${new URL(forgeOrigin).origin}`;
}
