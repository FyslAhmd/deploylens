import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getScanExitCode } from "../dist/scan-report.js";
import { runScan } from "../dist/scan.js";
import { formatTerminalReport } from "../dist/terminal-report.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function loadFixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
}

function callCli(args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  return result;
}

test("the healthy fixture passes the upstream and expected-port checks", () => {
  const input = { expectedPort: 5000, domain: "api.example.test" };
  const report = runScan(input, (request) => {
    assert.deepEqual(request, input);
    return loadFixture("healthy");
  });
  assert.deepEqual(report.findings.map(({ id, status }) => [id, status]), [
    ["DEP003", "pass"],
    ["DEP001", "pass"],
    ["DEP007", "pass"],
  ]);
  assert.deepEqual(report.summary, {
    coverage: "complete",
    counts: { pass: 3, warn: 0, fail: 0, skip: 0 },
  });
  assert.equal(getScanExitCode(report), 0);
});

test("the wrong-port fixture separates reachability from the expected-port check", () => {
  const collectFacts = () => loadFixture("wrong-port");
  const general = runScan({}, collectFacts);
  const focused = runScan({ expectedPort: 5000 }, collectFacts);
  assert.deepEqual(general.findings.map(({ id }) => id), ["DEP003"]);
  assert.deepEqual(focused.findings.map(({ id, status }) => [id, status]), [
    ["DEP003", "fail"],
    ["DEP001", "fail"],
    ["DEP007", "pass"],
  ]);
  assert.match(focused.findings[0].evidence.join(" "), /127\.0\.0\.1:3000 was refused/);
  assert.match(focused.findings[1].evidence.join(" "), /listener was observed at 127\.0\.0\.1:5000/);
  assert.equal(getScanExitCode(focused), 1);
});

test("an expected port is compared only to one unambiguous route", () => {
  const collectors = loadFixture("wrong-port");
  const nginx = collectors.find(({ collector }) => collector === "nginx");
  nginx.facts.push({ ...nginx.facts[0], domain: "other.example.test" });
  const broad = runScan({ expectedPort: 5000 }, () => collectors);
  const focused = runScan({ expectedPort: 5000, domain: "api.example.test" }, () => collectors);
  assert.equal(broad.findings.find(({ id }) => id === "DEP001").status, "skip");
  assert.equal(focused.findings.find(({ id }) => id === "DEP001").status, "fail");

  nginx.status = "partial";
  nginx.reason = "A configuration include was unreadable.";
  const partial = runScan({ expectedPort: 5000, domain: "api.example.test" }, () => collectors);
  assert.equal(partial.findings.find(({ id }) => id === "DEP001").status, "skip");
  assert.equal(partial.summary.coverage, "partial");
});

test("a scan with no available collector evidence exits 2", () => {
  const report = runScan({}, () => [{
    collector: "nginx", status: "skipped", reason: "Permission denied.", facts: [],
  }]);
  assert.equal(report.findings[0].status, "skip");
  assert.equal(report.summary.coverage, "unavailable");
  assert.equal(getScanExitCode(report), 2);
});

test("the CLI emits a single live JSON report from another directory", () => {
  const domain = "deploylens-cli-smoke-test.invalid";
  const result = callCli(["scan", "--domain", domain, "--health-path", "/health", "--json", "--verbose"]);
  assert.ok([0, 2].includes(result.status), result.stderr);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, "live");
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.probeSource, "local-loopback");
  assert.deepEqual(report.input, { domain, healthPath: "/health" });
  assert.deepEqual(report.coverage.map(({ collector }) => collector), ["nginx", "listeners", "pm2", "tcp", "http"]);
  assert.deepEqual(report.observations, { routes: [], listeners: [], pm2: [], tcp: [], http: [] });
  assert.equal(report.coverage.find(({ collector }) => collector === "http").status, "skipped");
});

test("the CLI uses its live heading and the terminal reporter puts failures first", () => {
  const overview = callCli(["scan"]);
  assert.ok([0, 1, 2].includes(overview.status));
  assert.match(overview.stdout, /^DeployLens · Server overview\n\n/u);
  assert.doesNotMatch(overview.stdout, /\b(?:DEP|COV)\d{3}\b/u);
  const terminal = callCli(["scan", "--domain", "deploylens-cli-smoke-test.invalid", "--verbose"]);
  assert.ok([0, 2].includes(terminal.status));
  assert.equal(terminal.stderr, "");
  assert.match(terminal.stdout, /^DeployLens live scan\n\n[^\n]+\n\n\[SKIP\] DEP003/);
  const report = runScan({ expectedPort: 5000 }, () => loadFixture("wrong-port"));
  const pass = { id: "EXAMPLE-1", status: "pass", title: "Passed", evidence: [] };
  const formatted = formatTerminalReport({ ...report, findings: [pass, ...report.findings] });
  assert.match(formatted, /^\[FAIL\] DEP003/);
  assert.match(formatted, /Next step:/);
});

test("invalid CLI usage writes stderr without writing JSON", () => {
  const result = callCli(["scan", "port", "65536", "--json"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /1 through 65535/);
});

test("CLI errors do not echo arbitrary argument text or print a JSON report", () => {
  for (const [args, message] of [
    [["scan", "--secret=private-marker", "--json"], /Unknown option/u],
    [["private-marker", "--json"], /Unknown command/u],
    [["scan", "--domain", "--json"], /missing a value or has an invalid value/u],
  ]) {
    const result = callCli(args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /private-marker/u);
  }
});
