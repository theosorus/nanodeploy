import assert from "node:assert/strict";
import { test } from "node:test";
import { addressKey, reserve } from "../src/ratelimit.ts";

test("parallel guesses are counted before any of them is checked", () => {
  const passed = Array.from({ length: 50 }, () => reserve("192.0.2.1", "parallel")).filter((a) => a.wait === 0);
  assert.equal(passed.length, 6);
});

test("signing in to one account does not buy guesses at others", () => {
  let guesses = 0;
  for (let i = 0; i < 100; i++) {
    if (reserve("192.0.2.2", `victim-${i}`).wait === 0) guesses++;
    const own = reserve("192.0.2.2", "attacker");
    if (own.wait === 0) own.succeeded();
  }
  assert.equal(guesses, 21);
});

test("a good password clears the account, and successes alone never lock an address", () => {
  for (let i = 0; i < 5; i++) assert.equal(reserve("192.0.2.3", "typo").wait, 0);
  const good = reserve("192.0.2.3", "typo");
  assert.equal(good.wait, 0);
  good.succeeded();
  for (let i = 0; i < 100; i++) {
    const again = reserve("192.0.2.3", "typo");
    assert.equal(again.wait, 0);
    again.succeeded();
  }
});

test("an attempt the busy password service refused is not a guess", async () => {
  for (let i = 0; i < 50; i++) {
    const attempt = reserve("192.0.2.4", "busy");
    assert.equal(attempt.wait, 0);
    await assert.rejects(attempt.unlessBusy(async () => { throw new Error("busy"); }), /busy/);
  }
});

test("one IPv6 subscriber is one client", () => {
  assert.equal(addressKey("2001:db8:1:2::1"), "2001:db8:1:2::/64");
  assert.equal(addressKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(addressKey("::1"), "0:0:0:0::/64");
  assert.equal(addressKey("::ffff:192.0.2.7"), "192.0.2.7");
  assert.equal(addressKey("192.0.2.7"), "192.0.2.7");
  assert.equal(addressKey("unknown"), "unknown");
});
