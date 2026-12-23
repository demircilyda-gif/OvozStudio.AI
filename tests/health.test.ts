import assert from "node:assert/strict";
import { test } from "node:test";
import { createReadinessProbe } from "../server/health.ts";

test("ready only when every check passes", async () => {
  const report = await createReadinessProbe({ a: () => true, b: async () => true })();
  assert.deepEqual(report, { ready: true, checks: { a: "ok", b: "ok" } });
});

test("a check that is false, throws or hangs makes the service not ready", async () => {
  const report = await createReadinessProbe(
    {
      falsy: () => false,
      throws: () => {
        throw new Error("no credentials");
      },
      hangs: () => new Promise<boolean>(() => {}),
      fine: () => true,
    },
    { timeoutMs: 20 }
  )();
  assert.equal(report.ready, false);
  assert.deepEqual(report.checks, { falsy: "fail", throws: "fail", hangs: "fail", fine: "ok" });
});

test("concurrent and repeated calls share one run until the cache expires", async () => {
  let runs = 0;
  const probe = createReadinessProbe({ a: () => ++runs > 0 }, { cacheMs: 30 });
  await Promise.all([probe(), probe()]);
  await probe();
  assert.equal(runs, 1);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await probe();
  assert.equal(runs, 2);
});
