import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectPm2Processes } from "../dist/pm2-processes.js";
import { formatCompactReport } from "../dist/compact-report.js";
import { runScan } from "../dist/scan.js";
import { formatTerminalReport } from "../dist/terminal-report.js";
import { readProcTask } from "../dist/pm2-lineage.js";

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
  return collectPm2Processes({ pm2Home: home, uid, platform: "linux", run: fakeRun(), readTask: async () => undefined, ...options });
}

function descendantOptions({ changeTask, changeSocket } = {}) {
  const tasks = new Map([[2999, 1], [12345, 2999], [12346, 12345], [12347, 12346]]);
  let refreshed = false;
  return {
    async readTask(pid) {
      if (!tasks.has(pid)) return undefined;
      const task = { parent: tasks.get(pid), uid, started: String(pid * 100), state: "S" };
      return refreshed && changeTask ? changeTask(pid, task) : task;
    },
    async collectListeners(refresh = false) {
      refreshed = refresh;
      return { collector: "listeners", status: "ok", facts: [{
        endpoint: appEndpoint, pid: refresh && changeSocket ? 12348 : 12347,
      }] };
    },
  };
}

test("a stable npm and shell process chain links the listener to the PM2 app in a domain scan", async (t) => {
  const options = descendantOptions();
  const result = await collect(await pm2Home(t), options);
  assert.equal(result.status, "ok");
  assert.deepEqual(result.facts[0], {
    name: "deploylens-api", state: "observed", pid: 12345, listeners: [],
    listenerLineage: [{ endpoint: appEndpoint, listenerPid: 12347, processChain: [12345, 12346, 12347] }],
  });

  const domain = "site.example.test";
  const report = runScan({ domain, expectedPort: 5000 }, () => [
    { collector: "nginx", status: "ok", facts: [{ domain, location: "/", upstream: appEndpoint,
      source: { kind: "on-disk-config", file: "site.conf", line: 4 } }] },
    { collector: "listeners", status: "ok", facts: [{ endpoint: appEndpoint, pid: 12347 }] },
    result,
  ]);
  assert.deepEqual(report.topology.endpoints[0].listeners[0].process, {
    name: "deploylens-api", pid: 12345, listenerPid: 12347, processChain: [12345, 12346, 12347],
  });
  assert.match(formatCompactReport(report), /deploylens-api linked to port 5000 through a child process/u);
  assert.match(formatTerminalReport(report), /listener PID 12347 \(process chain 12345 → 12346 → 12347\)/u);
});

test("a reused PID, reparented process, or changed socket cannot verify a descendant listener", async (t) => {
  const home = await pm2Home(t);
  for (const options of [
    { changeTask: (pid, task) => pid === 12347 ? { ...task, started: "1" } : task },
    { changeTask: (pid, task) => pid === 12346 ? { ...task, parent: 1 } : task },
    { changeTask: (pid, task) => pid === 12346 ? { ...task, uid: uid + 1 } : task },
    { changeSocket: true },
  ]) {
    const result = await collect(home, descendantOptions(options));
    assert.equal(result.status, "partial");
    assert.match(result.reason, /descendant process chain or listener changed/u);
    assert.deepEqual(result.facts[0].listeners, []);
    assert.equal(result.facts[0].listenerLineage, undefined);
  }
});

test("the Linux process reader identifies the running test process", { skip: process.platform !== "linux" }, async () => {
  const task = await readProcTask(process.pid);
  assert.equal(task?.parent, process.ppid);
  assert.equal(task?.uid, uid);
  assert.match(task?.started ?? "", /^\d+$/u);
});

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
