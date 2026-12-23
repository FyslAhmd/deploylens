import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectPm2Processes } from "../dist/pm2-processes.js";

const uid = process.geteuid();
const ps = readFileSync(new URL("./fixtures/pm2-ps.txt", import.meta.url), "utf8").replaceAll("TEST_UID", String(uid));
const ss = readFileSync(new URL("./fixtures/ss-listeners.txt", import.meta.url), "utf8");
const daemonOnly = ps.split("\n")[0] + "\n";
const appEndpoint = { address: "127.0.0.1", port: 5000 };

async function setup(t) {
  const temp = await mkdtemp(join(tmpdir(), "deploylens-pm2-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  return temp;
}

async function pm2Home(t) {
  const home = await setup(t);
  await mkdir(join(home, "pids"));
  await writeFile(join(home, "pm2.pid"), "2999");
  await writeFile(join(home, "pids", "deploylens-api-0.pid"), "12345");
  return home;
}

function fakeRun({ before = ps, after = before, socketOutput = ss } = {}) {
  let snapshots = 0;
  return async (file, args) => {
    if (file === "ss") {
      assert.deepEqual(args, ["-H", "-ltnp"]);
      return { ok: true, stdout: socketOutput, stderr: "" };
    }
    assert.equal(file, "ps");
    assert.deepEqual(args, ["-p", "2999,12345", "-o", "pid=,ppid=,euid=,stat=,lstart=,comm="]);
    return { ok: true, stdout: snapshots++ === 0 ? before : after, stderr: "" };
  };
}

function collect(home, options = {}) {
  return collectPm2Processes({ pm2Home: home, uid, platform: "linux", run: fakeRun(), ...options });
}

test("a live same-user PM2 child matches port 5000 by its exact socket PID", async (t) => {
  const home = await pm2Home(t);
  const sequence = [];
  const run = fakeRun();
  const result = await collect(home, {
    run(file, args) {
      sequence.push(file);
      return run(file, args);
    },
  });
  assert.deepEqual(sequence, ["ps", "ss", "ps"]);
  assert.deepEqual(result, {
    collector: "pm2",
    status: "ok",
    facts: [{ name: "deploylens-api", state: "observed", pid: 12345, listeners: [appEndpoint] }],
  });
});

test("a stale app PID file yields an unverified process, even with an ss PID match", async (t) => {
  const result = await collect(await pm2Home(t), { run: fakeRun({ before: daemonOnly }) });
  assert.equal(result.status, "partial");
  assert.deepEqual(result.facts, [{
    name: "deploylens-api",
    state: "unverified",
    reason: "The app PID did not identify a live, same-user child of the PM2 daemon.",
  }]);
});

test("wrong parent, zombie, and wrong-user processes are unverified", async (t) => {
  const home = await pm2Home(t);
  for (const before of [
    ps.replace("12345    2999", "12345       1"),
    ps.replace("Sl   Wed", "Z    Wed"),
    ps.replace(`12345    2999   ${uid}`, `12345    2999   ${uid + 1}`),
  ]) {
    const result = await collect(home, { run: fakeRun({ before }) });
    assert.equal(result.facts[0].state, "unverified");
    assert.equal(result.facts[0].listeners, undefined);
  }
});

test("the same numeric PID with a different start time is rejected after socket collection", async (t) => {
  const after = ps.replace("04:32:01", "04:32:02");
  const result = await collect(await pm2Home(t), { run: fakeRun({ after }) });
  assert.equal(result.status, "partial");
  assert.match(result.facts[0].reason, /changed during collection/iu);
});

test("an app PID file changed during the scan is unverified", async (t) => {
  const home = await pm2Home(t);
  const result = await collect(home, {
    async collectListeners() {
      await writeFile(join(home, "pids", "deploylens-api-0.pid"), "12346");
      return { collector: "listeners", status: "ok", facts: [{ endpoint: appEndpoint, pid: 12345 }] };
    },
  });
  assert.equal(result.facts[0].state, "unverified");
  assert.match(result.facts[0].reason, /changed during collection/iu);
});

test("shared and hidden ownership cannot establish an app's listener", async (t) => {
  const home = await pm2Home(t);
  const result = await collect(home, {
    collectListeners: async () => ({
      collector: "listeners",
      status: "ok",
      facts: [
        { endpoint: appEndpoint, pid: 12345 },
        { endpoint: appEndpoint, pid: 2999 },
        { endpoint: { address: "127.0.0.1", port: 8080 } },
      ],
    }),
  });
  assert.equal(result.status, "partial");
  assert.match(result.reason, /ambiguous ownership/iu);
  assert.deepEqual(result.facts, [{ name: "deploylens-api", state: "observed", pid: 12345, listeners: [] }]);
});

test("a reused daemon PID from an unrelated process is skipped", async (t) => {
  const before = ps.replace("PM2 v7.0.0: God", "not-the-daemon");
  const result = await collect(await pm2Home(t), { run: fakeRun({ before }) });
  assert.equal(result.status, "skipped");
  assert.match(result.reason, /daemon PID/iu);
  assert.deepEqual(result.facts, []);
});

test("a missing PM2 home stays absent and executes no commands", async (t) => {
  const home = join(await setup(t), ".pm2");
  const result = await collect(home, { run: async () => assert.fail("No command should run") });
  assert.equal(result.status, "skipped");
  await assert.rejects(access(home), { code: "ENOENT" });
});

test("empty and symlink-only PID directories cannot claim an app is stopped", async (t) => {
  const home = await pm2Home(t);
  const path = join(home, "pids", "deploylens-api-0.pid");
  await rm(path);
  const run = async () => assert.fail("No command should run without candidates");
  const empty = await collect(home, { run });
  assert.equal(empty.status, "skipped");
  assert.match(empty.reason, /no PM2 app PID files/iu);

  await symlink("../pm2.pid", path);
  const symlinked = await collect(home, { run });
  assert.equal(symlinked.status, "skipped");
  assert.match(symlinked.reason, /supported layout/iu);
});
