import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { formatCompactReport } from "../dist/compact-report.js";
import { formatJsonReport } from "../dist/report-output.js";
import { getScanExitCode } from "../dist/scan-report.js";
import { runScan } from "../dist/scan.js";
import { formatTerminalReport } from "../dist/terminal-report.js";

function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
}

const noPm2 = { collector: "pm2", status: "skipped", reason: "The PM2 state directory could not be read.", facts: [] };
const input = { expectedPort: 5000, domain: "api.example.test" };

test("related failures share a terminal block, with one next step and deduplicated route evidence", () => {
  const report = runScan(input, () => [...fixture("wrong-port"), noPm2]);
  const terminal = formatTerminalReport(report);
  const lines = terminal.split("\n");
  assert.match(lines[0], /^\[FAIL\] DEP003 \+ DEP001 api\.example\.test/u);
  assert.match(lines[1], /^  Next step: .*on-disk Nginx route for api\.example\.test.*127\.0\.0\.1:5000\./u);
  assert.equal((terminal.match(/sample-api\.conf:6/gu) ?? []).length, 1);
  assert.match(terminal, /TCP connection to 127\.0\.0\.1:3000 was refused/u);
  assert.match(terminal, /TCP connection to the expected endpoint 127\.0\.0\.1:5000 succeeded/u);
  assert.doesNotMatch(terminal, /^\[FAIL\] DEP001 /mu);
  assert.match(terminal, /2 failed/u);
  assert.equal(report.summary.coverage, "partial");
  assert.equal(getScanExitCode(report), 1);
});

test("a grouped report asks the user to verify the current service when the expected endpoint is unverified", () => {
  const facts = fixture("wrong-port");
  const tcp = facts.find(({ collector }) => collector === "tcp");
  tcp.facts = tcp.facts.filter(({ target }) => target.port !== 5000);
  const terminal = formatTerminalReport(runScan(input, () => facts));
  assert.match(terminal.split("\n")[0], /^\[FAIL\] DEP003 \+ DEP001/u);
  assert.match(terminal.split("\n")[1], /intended service for api\.example\.test.*127\.0\.0\.1:3000/u);
});

test("different route locations or sources stay separate even for the same site and endpoint", () => {
  const original = runScan(input, () => fixture("wrong-port"));
  for (const change of [
    (route) => ({ ...route, location: "/api" }),
    (route) => ({ ...route, source: { ...route.source, line: 42 } }),
  ]) {
    const report = {
      ...original,
      findings: original.findings.map((finding) => finding.id === "DEP001"
        ? { ...finding, route: change(finding.route) }
        : finding),
    };
    const output = formatTerminalReport(report);
    assert.match(output, /^\[FAIL\] DEP003 /mu);
    assert.match(output, /^\[FAIL\] DEP001 /mu);
    assert.doesNotMatch(output, /DEP003 \+ DEP001/u);
  }
});

test("one ranked JSON report preserves individual rules, evidence and probe source", () => {
  const target = { address: "127.0.0.1", port: 5000 };
  const report = runScan({ ...input, healthPath: "/health" }, () => [
    ...fixture("wrong-port"), noPm2,
    { collector: "http", status: "ok", facts: [{ target, path: "/health", outcome: "response", statusCode: 401 }] },
  ]);
  const serialized = JSON.parse(formatJsonReport(report));
  assert.equal(serialized.mode, "live");
  assert.equal(serialized.schemaVersion, 1);
  assert.equal(serialized.probeSource, "local-loopback");
  assert.deepEqual(serialized.findings.map(({ id, status }) => [id, status]), [
    ["DEP003", "fail"], ["DEP001", "fail"], ["DEP006", "warn"], ["COV003", "skip"], ["DEP007", "pass"],
  ]);
  assert.deepEqual(serialized.findings[0].route, serialized.findings[1].route);
  assert.deepEqual(serialized.input, report.input);
  assert.deepEqual(serialized.coverage, report.coverage);
  assert.deepEqual(serialized.summary, report.summary);
});

test("terminal and JSON formatters strip control sequences in observed names and evidence", () => {
  const unsafe = "\u001b[31mexample\u001b[0m\u202E\n\t\u009Capp\u001b]0;fake-window-title\u0007";
  const report = runScan({}, () => [
    { collector: "pm2", status: "ok", facts: [{ name: unsafe, state: "observed", pid: 404, listeners: [] }] },
    { collector: "nginx", status: "skipped", reason: unsafe, facts: [] },
  ]);
  const terminal = formatTerminalReport(report);
  const json = JSON.parse(formatJsonReport(report));
  for (const value of [terminal, formatCompactReport(report), json.observations.pm2[0].name, json.coverage[1].reason, ...json.findings[0].evidence]) {
    assert.doesNotMatch(value, /[\u001b\u202E\u009C\t]|fake-window-title/u);
    assert.match(value, /exampleapp/u);
  }
});

test("compact port report groups skipped Nginx checks and keeps PM2 ownership uncertain", () => {
  const report = runScan({ expectedPort: 3000 }, () => [
    { collector: "nginx", status: "skipped", reason: "Unsupported proxy configuration.", facts: [] },
    { collector: "listeners", status: "ok", facts: [{ endpoint: { address: "*", port: 3000 }, pid: 59864 }] },
    { collector: "pm2", status: "ok", facts: [{ name: "resu-ag", state: "observed", pid: 59850, listeners: [] }] },
    { collector: "tcp", status: "ok", facts: [
      { target: { address: "127.0.0.1", port: 3000 }, outcome: "reachable" },
      { target: { address: "::1", port: 3000 }, outcome: "reachable" },
    ] },
  ]);
  const output = formatCompactReport(report);
  assert.match(output, /^DeployLens · Port 3000\n\n✓ TCP +Port 3000 is reachable on IPv4 and IPv6 loopback/mu);
  assert.equal(output.split("\n").filter((line) => line.startsWith("? Nginx")).length, 1);
  assert.match(output, /Observed resu-ag\. Ownership of port 3000 is unverified/u);
  assert.match(output, /1 passed · 0 failed · 3 skipped · partial coverage/u);
  assert.doesNotMatch(output, /DEP\d|59850|59864|\u001b/u);
});

test("a usable partial report leads with a summary and an unavailable report exits 2", () => {
  const usable = runScan(input, () => [...fixture("healthy"), noPm2]);
  assert.match(formatTerminalReport(usable), /^3 checks passed\. Collector coverage is partial\./u);
  assert.match(formatTerminalReport(usable), /\[SKIP\] COV003/u);
  assert.equal(getScanExitCode(usable), 0);

  const unavailable = runScan({}, () => [noPm2]);
  assert.match(formatTerminalReport(unavailable), /^No usable evidence was collected\./u);
  assert.equal(getScanExitCode(unavailable), 2);
});
