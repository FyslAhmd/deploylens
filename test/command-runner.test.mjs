import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runCommand } from "../dist/command-runner.js";

test("the runner passes literal arguments and sets the parsing locale", async () => {
  const argument = "value with spaces; $DEMO";
  const result = await runCommand(process.execPath, [
    "-e", "console.log(JSON.stringify([process.env.LC_ALL, process.argv[1]]));",
    argument,
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), ["C", argument]);
});

test("the runner recognizes a missing executable", async () => {
  const missingFile = join(tmpdir(), `deploylens-missing-command-${process.pid}`);
  assert.deepEqual(await runCommand(missingFile, []), { ok: false, reason: "not-found" });
});

test("a child access error is classified without returning raw output", async () => {
  const result = await runCommand(process.execPath, [
    "-e", "console.error('Operation not permitted: internal detail'); process.exit(1);",
  ]);
  assert.deepEqual(result, { ok: false, reason: "permission-denied" });
});

test("a child that exceeds its timeout is stopped", async () => {
  const result = await runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    timeoutMs: 100,
  });
  assert.deepEqual(result, { ok: false, reason: "timeout" });
});

test("oversized output is discarded and distinguished from timeout", async () => {
  const result = await runCommand(process.execPath, ["-e", "console.log('x'.repeat(4096));"], {
    maxOutputBytes: 128,
  });
  assert.deepEqual(result, { ok: false, reason: "output-limit" });
});
