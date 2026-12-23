import assert from "node:assert/strict";
import test from "node:test";
import { collectLiveFacts } from "../dist/live-collectors.js";
import { runScan } from "../dist/scan.js";
import { formatTerminalReport } from "../dist/terminal-report.js";

const lab = { address: "127.0.0.1", port: 5000 };
const other = { address: "127.0.0.1", port: 6000 };
const configured = {
  domain: "api.example.test", location: "/", upstream: lab,
  source: { kind: "on-disk-config", file: "lab.conf", line: 6 },
};
const nginx = { collector: "nginx", status: "ok", facts: [configured] };
const listeners = { collector: "listeners", status: "ok", facts: [{ endpoint: lab, pid: 12345 }] };
const pm2 = {
  collector: "pm2", status: "ok",
  facts: [{ name: "deploylens-api", state: "observed", pid: 12345, listeners: [lab] }],
};
const tcp = {
  collector: "tcp", status: "ok",
  facts: [{ target: lab, outcome: "reachable" }],
};

test("PM2 and the host report share the same listener snapshot", async () => {
  const input = { expectedPort: 5000 };
  let calls = 0;
  const facts = await collectLiveFacts(input, {
    nginx: async () => nginx,
    listeners: async () => {
      calls++;
      return listeners;
    },
    pm2: async (readListeners) => {
      assert.deepEqual(await readListeners(), listeners);
      assert.deepEqual(await readListeners(), listeners);
      return pm2;
    },
    probes: async (request, routes) => {
      assert.deepEqual(request, input);
      assert.deepEqual(routes, nginx.facts);
      return [tcp];
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(facts, [nginx, listeners, pm2, tcp]);
  const report = runScan(input, () => facts);
  assert.deepEqual(report.observations.pm2, pm2.facts);
  const endpoint = report.topology.endpoints.find(({ target }) => target.address === lab.address);
  assert.deepEqual(endpoint.listeners[0].process, { name: "deploylens-api", pid: 12345 });
  assert.match(formatTerminalReport(report), /deploylens-api — observed PID 12345 → 127\.0\.0\.1:5000/u);
  assert.match(formatTerminalReport(report), /127\.0\.0\.1:5000 — reachable/u);
});

test("a missing PM2 instance still produces listener and upstream evidence", async () => {
  const facts = await collectLiveFacts({}, {
    nginx: async () => nginx,
    listeners: async () => listeners,
    pm2: async () => ({ collector: "pm2", status: "skipped", reason: "No PM2 home", facts: [] }),
    probes: async () => [tcp],
  });
  const report = runScan({}, () => facts);
  assert.equal(report.summary.coverage, "partial");
  assert.equal(report.findings[0].status, "pass");
  assert.deepEqual(report.observations.listeners, listeners.facts);
  assert.deepEqual(report.observations.tcp, tcp.facts);
});

test("an unexpected collector error leaves unrelated evidence available", async () => {
  const input = { expectedPort: 5000 };
  const facts = await collectLiveFacts(input, {
    nginx: async () => { throw new Error("private detail"); },
    listeners: async () => listeners,
    pm2: async () => { throw new Error("private PM2 detail"); },
    probes: async (request, routes) => {
      assert.deepEqual(request, input);
      assert.deepEqual(routes, []);
      return [tcp];
    },
  });
  const report = runScan(input, () => facts);
  assert.deepEqual(report.coverage.map(({ status }) => status), ["skipped", "ok", "skipped", "ok"]);
  assert.deepEqual(report.observations.tcp, tcp.facts);
  assert.doesNotMatch(JSON.stringify(report), /private/iu);
});

test("probe failure does not remove inventory coverage and optional HTTP is marked skipped", async () => {
  const input = { healthPath: "/health" };
  const facts = await collectLiveFacts(input, {
    nginx: async () => nginx,
    listeners: async () => listeners,
    pm2: async () => pm2,
    probes: async () => { throw new Error("probe failure"); },
  });
  const report = runScan(input, () => facts);
  assert.deepEqual(report.coverage.map(({ collector, status }) => [collector, status]), [
    ["nginx", "ok"], ["listeners", "ok"], ["pm2", "ok"], ["tcp", "skipped"], ["http", "skipped"],
  ]);
  assert.deepEqual(report.observations.pm2, pm2.facts);
});

test("a domain-focused report keeps only matching routes and relevant listener and PM2 evidence", () => {
  const facts = [
    { ...nginx, facts: [configured, { ...configured, domain: "other.example.test", upstream: other }] },
    { ...listeners, facts: [...listeners.facts, { endpoint: other, pid: 6789 }] },
    { ...pm2, facts: [
      { ...pm2.facts[0], listeners: [lab, other] },
      { name: "other-app", state: "observed", pid: 6789, listeners: [other] },
    ] },
    { ...tcp, facts: [...tcp.facts, { target: other, outcome: "refused" }] },
  ];
  const focused = runScan({ domain: "api.example.test" }, () => facts);
  assert.deepEqual(focused.observations, {
    routes: nginx.facts, listeners: listeners.facts, pm2: pm2.facts, tcp: tcp.facts, http: [],
  });
  assert.deepEqual(focused.findings.map(({ status }) => status), ["pass"]);
  assert.doesNotMatch(JSON.stringify(focused), /other\.example\.test|other-app|6000/u);

  const broad = runScan({ expectedPort: 5000 }, () => facts);
  assert.equal(broad.observations.routes.length, 2);
  assert.ok(broad.findings.some(({ title }) => title.includes("other.example.test")));
});
