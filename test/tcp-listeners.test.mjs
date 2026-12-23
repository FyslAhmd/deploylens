import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { collectTcpListeners } from "../dist/tcp-listeners.js";

const labOutput = readFileSync(new URL("./fixtures/ss-listeners.txt", import.meta.url), "utf8");

function collect(stdout, stderr = "") {
  return collectTcpListeners({
    platform: "linux",
    run: async () => ({ ok: true, stdout, stderr }),
  });
}

test("the Linux collector calls ss with fixed arguments and parses a lab snapshot", async () => {
  const result = await collectTcpListeners({
    platform: "linux",
    run: async (file, args) => {
      assert.equal(file, "ss");
      assert.deepEqual(args, ["-H", "-ltnp"]);
      return { ok: true, stdout: labOutput, stderr: "" };
    },
  });
  assert.deepEqual(result, {
    collector: "listeners",
    status: "ok",
    facts: [
      { endpoint: { address: "127.0.0.1", port: 8080 } },
      { endpoint: { address: "127.0.0.1", port: 5000 }, pid: 12345 },
      { endpoint: { address: "127.0.0.53%lo", port: 53 } },
      { endpoint: { address: "*", port: 3000 } },
      { endpoint: { address: "0.0.0.0", port: 443 } },
      { endpoint: { address: "::", port: 443 } },
      { endpoint: { address: "::1", port: 5432 } },
    ],
  });
});

test("a socket shared by multiple visible processes keeps each distinct PID", async () => {
  const result = await collect(
    'LISTEN 0 511 [fe80::1%eth0]:5000 [::]:* users:(("worker pid=99",pid=12,fd=4),("worker",pid=12,fd=5),("worker",pid=34,fd=4))',
  );
  assert.equal(result.status, "ok");
  assert.deepEqual(result.facts, [
    { endpoint: { address: "fe80::1%eth0", port: 5000 }, pid: 12 },
    { endpoint: { address: "fe80::1%eth0", port: 5000 }, pid: 34 },
  ]);
});

test("malformed rows make a report partial without discarding valid listeners", async () => {
  const result = await collect(`${labOutput}private process text\nLISTEN 0 1 127.0.0.1:65536 0.0.0.0:*\n`);
  assert.equal(result.status, "partial");
  assert.equal(result.facts.length, 7);
  assert.match(result.reason, /unrecognized ss output in 2/iu);
  assert.doesNotMatch(JSON.stringify(result), /private process text/);
});

test("blank output is a verified empty inventory and unreadable output is skipped", async () => {
  assert.deepEqual(await collect("\n  \n"), { collector: "listeners", status: "ok", facts: [] });
  const unreadable = await collect("unexpected output\n");
  assert.equal(unreadable.status, "skipped");
  assert.match(unreadable.reason, /unrecognized ss output/iu);
  assert.deepEqual(unreadable.facts, []);
});

test("a command diagnostic is summarized without exposing stderr", async () => {
  const result = await collect(labOutput, "internal diagnostic");
  assert.equal(result.status, "partial");
  assert.equal(result.facts.length, 7);
  assert.match(result.reason, /diagnostic/iu);
  assert.doesNotMatch(JSON.stringify(result), /internal diagnostic/);
});

test("a missing binary, access error, and timeout each produce a distinct skipped result", async () => {
  for (const [reason, message] of [
    ["not-found", /unavailable/iu],
    ["permission-denied", /permission denied/iu],
    ["timeout", /timed out/iu],
    ["output-limit", /output limit/iu],
    ["failed", /failed/iu],
  ]) {
    const result = await collectTcpListeners({
      platform: "linux",
      run: async () => ({ ok: false, reason }),
    });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, message);
    assert.deepEqual(result.facts, []);
  }
});

test("the collector skips macOS without executing a Linux command", async () => {
  const result = await collectTcpListeners({
    platform: "darwin",
    run: async () => assert.fail("ss must not run outside Linux"),
  });
  assert.equal(result.status, "skipped");
  assert.match(result.reason, /requires Linux/iu);
  assert.deepEqual(result.facts, []);
});
