import assert from "node:assert/strict";
import test from "node:test";
import { getScanExitCode } from "../dist/scan-report.js";
import { runScan } from "../dist/scan.js";

const labSite = "api.example.test";
const v4 = (port = 5000) => ({ address: "127.0.0.1", port });
const v6 = (port = 5000) => ({ address: "::1", port });
const probe = (target, outcome, reason) => ({
  target,
  outcome,
  ...(reason ? { reason } : {}),
});
const route = (upstream) => ({
  domain: labSite,
  location: "/",
  upstream,
  source: {
    kind: "on-disk-config",
    file: "/etc/nginx/conf.d/lab.conf",
    line: 6,
  },
});

function scan(input, facts) {
  return runScan(input, () => facts);
}

function portScan(
  tcp,
  listenerCollector = { collector: "listeners", status: "ok", facts: [] },
) {
  return scan({ expectedPort: 5000 }, [
    listenerCollector,
    { collector: "tcp", status: "ok", facts: tcp },
  ]);
}

const find = (report, id) => report.findings.find((entry) => entry.id === id);

test("DEP007 passes when IPv4 connects and IPv6 refuses, without assigning app intent", () => {
  const report = portScan([probe(v4(), "reachable"), probe(v6(), "refused")], {
    collector: "listeners",
    status: "ok",
    facts: [{ endpoint: v4(), pid: 444 }],
  });
  const check = find(report, "DEP007");
  assert.equal(check.status, "pass");
  assert.match(check.title, /reachable on IPv4/u);
  assert.match(check.evidence.join(" "), /127\.0\.0\.1:5000: reachable/u);
  assert.match(check.evidence.join(" "), /\[::1\]:5000: refused/u);
  assert.match(check.evidence.join(" "), /PID 444/u);
  assert.doesNotMatch(check.title, /app.*running/iu);
  assert.equal(getScanExitCode(report), 0);
});

test("DEP007 reports IPv6 success and includes both families when both connect", () => {
  const ipv6 = portScan([probe(v4(), "refused"), probe(v6(), "reachable")]);
  assert.match(find(ipv6, "DEP007").title, /reachable on IPv6/u);
  const both = portScan([probe(v4(), "reachable"), probe(v6(), "reachable")]);
  assert.match(find(both, "DEP007").title, /reachable on IPv4 and IPv6/u);
});

test("DEP007 fails when a complete inventory is empty and every applicable loopback refuses", () => {
  const report = portScan([probe(v4(), "refused"), probe(v6(), "refused")]);
  const check = find(report, "DEP007");
  assert.equal(check.status, "fail");
  assert.match(
    check.evidence.join(" "),
    /local network namespace.*no TCP bind/u,
  );
  assert.match(check.nextStep, /intended application/u);
  assert.equal(getScanExitCode(report), 1);
});

test("an explicitly unavailable family is excluded from the refusal requirement", () => {
  const unavailable6 = probe(v6(), "unknown", "address-family-unavailable");
  const report = portScan([probe(v4(), "refused"), unavailable6]);
  assert.equal(find(report, "DEP007").status, "fail");
  assert.match(
    find(report, "DEP007").evidence.join(" "),
    /\[::1\]:5000: address family unavailable/u,
  );
  const neither = portScan([
    probe(v4(), "unknown", "address-family-unavailable"),
    unavailable6,
  ]);
  assert.equal(find(neither, "DEP007").status, "skip");
});

test("DEP007 withholds a failure for a missing or unknown probe and warns about a timeout", () => {
  for (const [tcp, status, evidence] of [
    [[probe(v4(), "refused")], "skip", /no result available/u],
    [
      [probe(v4(), "refused"), probe(v6(), "unknown")],
      "skip",
      /result unknown/u,
    ],
    [[probe(v4(), "refused"), probe(v6(), "timeout")], "warn", /timed out/u],
  ]) {
    const report = portScan(tcp);
    assert.equal(find(report, "DEP007").status, status);
    assert.match(find(report, "DEP007").evidence.join(" "), evidence);
    assert.equal(find(report, "DEP007").nextStep, undefined);
    assert.equal(getScanExitCode(report), 0);
  }
});

test("DEP007 requires complete listener coverage even when both loopback addresses refuse", () => {
  for (const status of ["partial", "skipped"]) {
    const report = portScan([probe(v4(), "refused"), probe(v6(), "refused")], {
      collector: "listeners",
      status,
      reason: "Permission denied while reading listeners.",
      facts: [],
    });
    assert.equal(find(report, "DEP007").status, "skip");
    assert.match(
      find(report, "DEP007").evidence.join(" "),
      /Permission denied/u,
    );
    assert.equal(find(report, "COV002").status, "skip");
    assert.equal(getScanExitCode(report), 0);
  }
});

test("DEP007 preserves another-address binds and warns separately for a wildcard bind", () => {
  for (const [address, title] of [
    ["192.0.2.11", /bound on another address/u],
    ["0.0.0.0", /observed listener/u],
  ]) {
    const report = portScan([probe(v4(), "refused"), probe(v6(), "refused")], {
      collector: "listeners",
      status: "ok",
      facts: [{ endpoint: { address, port: 5000 } }],
    });
    const check = find(report, "DEP007");
    assert.equal(check.status, "warn");
    assert.match(check.title, title);
    assert.match(check.evidence.join(" "), /Loopback|refused/u);
    assert.ok(check.evidence.some((line) => line.includes(address + ":5000")));
    assert.match(check.evidence.join(" "), /ownership is unknown/u);
    assert.equal(getScanExitCode(report), 0);
  }
});

test("DEP001 reports an on-disk mismatch even when both ports accept connections", () => {
  const report = scan({ domain: labSite, expectedPort: 5000 }, [
    { collector: "nginx", status: "ok", facts: [route(v4(6000))] },
    {
      collector: "tcp",
      status: "ok",
      facts: [probe(v4(), "reachable"), probe(v4(6000), "reachable")],
    },
  ]);
  const check = find(report, "DEP001");
  const evidence = check.evidence.join(" ");
  assert.equal(check.status, "fail");
  assert.match(evidence, /on disk.*127\.0\.0\.1:6000/u);
  assert.match(evidence, /Expected application port: 5000/u);
  assert.match(evidence, /connections succeeded on both/u);
  assert.match(check.nextStep, /Verify whether/u);
  assert.equal(find(report, "DEP003").status, "pass");
  assert.equal(find(report, "DEP007").status, "pass");
});

test("DEP003 distinguishes a refusal, timeout, and insufficient evidence at the exact target", () => {
  const target = v6(6000);
  for (const [probes, status, explanation] of [
    [[probe(target, "refused")], "fail", /\[::1\]:6000 was refused/u],
    [[probe(target, "timeout")], "warn", /\[::1\]:6000 timed out/u],
    [
      [probe(v4(6000), "reachable")],
      "skip",
      /No usable TCP probe.*\[::1\]:6000/u,
    ],
    [
      [probe(target, "unknown", "address-family-unavailable")],
      "skip",
      /address family.*unavailable/u,
    ],
  ]) {
    const report = scan({}, [
      { collector: "nginx", status: "ok", facts: [route(target)] },
      { collector: "tcp", status: "ok", facts: probes },
    ]);
    const check = find(report, "DEP003");
    assert.equal(check.status, status);
    assert.match(check.evidence.join(" "), explanation);
  }
});

test("DEP006 treats HTTP 500 independently from reachable TCP and leaves access-protected health unverified", () => {
  const target = v4();
  for (const [statusCode, status] of [
    [500, "fail"],
    [401, "warn"],
    [403, "warn"],
  ]) {
    const facts = [
      { collector: "nginx", status: "ok", facts: [route(target)] },
      { collector: "tcp", status: "ok", facts: [probe(target, "reachable")] },
      {
        collector: "http",
        status: "ok",
        facts: [{ target, path: "/health", outcome: "response", statusCode }],
      },
    ];
    const report = scan({ healthPath: "/health" }, facts);
    const check = find(report, "DEP006");
    assert.equal(find(report, "DEP003").status, "pass");
    assert.equal(check.status, status);
    assert.ok(
      check.evidence.some((line) =>
        line.includes(`127.0.0.1:5000/health returned HTTP ${statusCode}`),
      ),
    );
    if (status === "warn")
      assert.match(check.evidence.join(" "), /health is unverified/u);
    assert.equal(
      find(scan({ healthPath: "/other" }, facts), "DEP006"),
      undefined,
    );
    assert.equal(find(scan({}, facts), "DEP006"), undefined);
  }
});

test("coverage findings use stable collector IDs and explain incomplete evidence without prescribing a fix", () => {
  const limitations = [
    ["nginx", "partial", "Unsupported Nginx proxy configuration."],
    ["listeners", "skipped", "The ss command is unavailable."],
    ["pm2", "skipped", "Permission denied while checking PM2 state."],
    ["tcp", "partial", "The probe budget left one target unchecked."],
    ["http", "skipped", "No selected target was confirmed reachable over TCP."],
  ];
  const report = scan(
    { expectedPort: 5000, healthPath: "/health" },
    limitations.map(([collector, status, reason]) => ({
      collector,
      status,
      reason,
      facts: [],
    })),
  );
  for (const [index, [, , reason]] of limitations.entries()) {
    const check = find(report, `COV00${index + 1}`);
    assert.equal(check.status, "skip");
    assert.deepEqual(check.evidence, [reason]);
    assert.equal(check.nextStep, undefined);
  }
  assert.equal(find(report, "DEP001").status, "skip");
  assert.equal(getScanExitCode(report), 2);
});
