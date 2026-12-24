import { isIP } from "node:net";

// Slows down password guessing, per client address and per account name. A few
// mistakes are free (typos happen; a household or an office shares an address,
// so it gets more), then each one doubles the wait, up to five minutes. In
// memory on purpose: gate is one process, and a restart forgetting the counters
// costs an attacker a reboot of someone else's server.
type Entry = { fails: number; until: number; seen: number };
const entries = new Map<string, Entry>();
const FREE_LOGIN = 5;
const FREE_ADDRESS = 20;
const MAX_WAIT = 300_000;
const MAX_ENTRIES = 10_000;

function boundedSet<T>(map: Map<string, T>, key: string, value: T) {
  if (!map.has(key) && map.size >= MAX_ENTRIES) map.delete(map.keys().next().value!);
  map.set(key, value);
}

const windows = new Map<string, { count: number; until: number }>();
// Reserve before doing work: concurrent attempts cannot all pass a counter
// which was previously incremented only after a password check finished.
export function take(key: string, maximum: number, windowMs: number): number {
  const now = Date.now();
  const bucket = windows.get(key);
  if (!bucket || bucket.until <= now) {
    boundedSet(windows, key, { count: 1, until: now + windowMs });
    return 0;
  }
  if (bucket.count >= maximum) return Math.max(1, Math.ceil((bucket.until - now) / 1000));
  bucket.count++;
  return 0;
}

function waitSeconds(keys: string[]): number {
  const now = Date.now();
  let wait = 0;
  for (const k of keys) {
    const e = entries.get(k);
    if (e && e.until > now) wait = Math.max(wait, Math.ceil((e.until - now) / 1000));
  }
  return wait;
}

// An attempt counts as a failure from the start, before anything asynchronous:
// a burst of parallel guesses cannot all pass a counter that only moves once a
// password check has finished. A good password then clears the counter of that
// account, but only takes this one attempt back from the address: signing in to
// one's own account must not buy more guesses at someone else's.
export function reserve(address: string, login?: string) {
  const addressEntry = `ip:${addressKey(address)}`;
  const loginEntry = login === undefined ? null : `login:${login.toLowerCase()}`;
  const keys = loginEntry ? [addressEntry, loginEntry] : [addressEntry];
  const wait = waitSeconds(keys);
  const undo = wait > 0 ? [] : keys.map((k) => count(k, k === addressEntry ? FREE_ADDRESS : FREE_LOGIN));
  const refund = () => undo.splice(0).forEach((f) => f());
  return {
    wait,
    succeeded() {
      refund();
      if (loginEntry) entries.delete(loginEntry);
    },
    // a check that never ran (the password queue is full) is not a guess
    async unlessBusy<T>(check: () => Promise<T>): Promise<T> {
      try {
        return await check();
      } catch (err) {
        refund();
        throw err;
      }
    },
  };
}

// counts one failure and returns how to take it back
function count(key: string, free: number) {
  const now = Date.now();
  const e = entries.get(key) ?? { fails: 0, until: 0, seen: now };
  const before = e.until;
  e.fails += 1;
  e.seen = now;
  if (e.fails > free) e.until = now + Math.min(1000 * 2 ** (e.fails - free), MAX_WAIT);
  const own = e.until;
  boundedSet(entries, key, e);
  return () => {
    e.fails -= 1;
    // leave a wait that a later failure has set
    if (e.until === own) e.until = before;
  };
}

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

// forget addresses that went quiet, so the map cannot grow without bound
setInterval(() => {
  const cutoff = Date.now() - 3_600_000;
  for (const [k, e] of entries) if (e.seen < cutoff && e.until < Date.now()) entries.delete(k);
  for (const [k, e] of windows) if (e.until < Date.now()) windows.delete(k);
}, 600_000).unref();
