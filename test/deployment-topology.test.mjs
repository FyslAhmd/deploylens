import assert from "node:assert/strict";
import test from "node:test";
import { runScan } from "../dist/scan.js";

const ipv4 = (port) => ({ address: "127.0.0.1", port });
const ipv6 = (port) => ({ address: "::1", port });
const labSite = "api.example.test";
const otherSite = "second.example.test";
const route = (domain, upstream, location = "/") => ({
  domain, upstream, location, source: { kind: "on-disk-config", file: "example.conf", line: 6 },
});

function scan(input, { routes = [], listeners = [], pm2 = [], tcp = [], http = [], incomplete = false }) {
  const nginx = incomplete
    ? { collector: "nginx", status: "partial", reason: "A routing include is unreadable.", facts: routes }
    : { collector: "nginx", status: "ok", facts: routes };
  return runScan(input, () => [
    nginx,
    { collector: "listeners", status: "ok", facts: listeners },
    { collector: "pm2", status: "ok", facts: pm2 },
    { collector: "tcp", status: "ok", facts: tcp },
    { collector: "http", status: "ok", facts: http },
  ]);
}

const expectedFinding = (report) => report.findings.find(({ id }) => id === "DEP001");
const endpoint = (report, target) => report.topology.endpoints.find(({ target: item }) =>
  item.address === target.address && item.port === target.port,
);

test("a port-only scan lists both candidate sites without choosing a route", () => {
  const routes = [route(labSite, ipv4(5000)), route(otherSite, ipv4(6000))];
  const tcp = [
    { target: ipv4(5000), outcome: "reachable" },
    { target: ipv6(5000), outcome: "refused" },
    { target: ipv4(6000), outcome: "reachable" },
  ];
  const broad = scan({ expectedPort: 5000 }, { routes, tcp });
  assert.deepEqual(broad.topology.sites.map(({ domain }) => domain), [labSite, otherSite]);
  assert.deepEqual(broad.topology.expectedPort, {
    port: 5000, candidateDomains: [labSite, otherSite],
    comparison: { status: "skipped", reason: "ambiguous-routes" },
  });
  assert.equal(expectedFinding(broad).status, "skip");
  assert.match(expectedFinding(broad).evidence.join(" "), /api\.example\.test, second\.example\.test/u);
  assert.match(expectedFinding(broad).nextStep, /--domain/u);
  assert.equal(endpoint(broad, ipv4(5000)).tcp.outcome, "reachable");
  assert.equal(endpoint(broad, ipv6(5000)).tcp.outcome, "refused");
  assert.equal(broad.summary.counts.fail, 0);

  const focused = scan({ expectedPort: 5000, domain: otherSite }, { routes, tcp });
  assert.deepEqual(focused.topology.sites.map(({ domain }) => domain), [otherSite]);
  assert.equal(focused.topology.expectedPort.comparison.status, "selected");
  assert.equal(focused.topology.expectedPort.comparison.route.upstream.port, 6000);
  assert.equal(expectedFinding(focused).status, "fail");
  assert.match(expectedFinding(focused).title, /second\.example\.test/u);
});

test("one visible route plus incomplete routing evidence keeps the comparison unverified", () => {
  const report = scan({ domain: labSite, expectedPort: 5000 }, {
    routes: [route(labSite, ipv4(5000))],
    tcp: [{ target: ipv4(5000), outcome: "reachable" }],
    incomplete: true,
  });
  assert.deepEqual(report.topology.expectedPort.comparison, {
    status: "skipped", reason: "incomplete-routing-coverage",
  });
  assert.equal(expectedFinding(report).status, "skip");
  assert.equal(report.findings.find(({ id }) => id === "DEP003").status, "pass");
});

test("a scan without an expected port groups routes and keeps unrelated listeners out of route evidence", () => {
  const direct = ipv4(5000);
  const failed = ipv4(6000);
  const routes = [route(labSite, direct), route(labSite, direct, "/health"), route(otherSite, failed)];
  const unrelated = { address: "192.0.2.10", port: 6000 };
  const report = scan({ healthPath: "/health" }, {
    routes,
    listeners: [{ endpoint: direct, pid: 204 }, { endpoint: unrelated, pid: 205 }],
    pm2: [{ name: "separate-app", state: "observed", pid: 205, listeners: [unrelated] }],
    tcp: [{ target: direct, outcome: "reachable" }, { target: failed, outcome: "refused" }],
    http: [{ target: direct, path: "/health", outcome: "response", statusCode: 200 }],
  });
  assert.deepEqual(report.topology.sites[0].routes.map(({ location }) => location), ["/", "/health"]);
  assert.equal(report.topology.endpoints.length, 2);
  assert.equal(endpoint(report, direct).http[0].statusCode, 200);
  assert.deepEqual(endpoint(report, failed).listeners, []);
  assert.equal(endpoint(report, failed).http.length, 0);
  assert.equal(report.observations.pm2[0].name, "separate-app");
  assert.equal(report.findings.filter(({ id }) => id === "DEP001").length, 0);
  assert.equal(report.findings.find(({ title }) => title.includes(otherSite)).status, "fail");
});

test("wildcard binds are explicit and a process link requires the same verified PID and bind", () => {
  const wide4 = { address: "0.0.0.0", port: 5000 };
  const wide6 = { address: "::", port: 5000 };
  const unspecified = { address: "*", port: 5000 };
  const conflicts = ipv6(5000);
  const report = scan({ expectedPort: 5000 }, {
    routes: [route(labSite, ipv4(5000))],
    listeners: [
      { endpoint: wide4, pid: 201 }, { endpoint: wide6, pid: 202 }, { endpoint: unspecified },
      { endpoint: conflicts, pid: 203 }, { endpoint: conflicts, pid: 204 },
    ],
    pm2: [
      { name: "app-v4", state: "observed", pid: 201, listeners: [wide4] },
      { name: "unlinked-v6", state: "observed", pid: 202, listeners: [] },
      { name: "shared-app", state: "observed", pid: 203, listeners: [conflicts] },
      { name: "unknown-app", state: "unverified", reason: "No PID evidence." },
    ],
    tcp: [{ target: ipv6(5000), outcome: "refused" }],
  });
  const v4 = endpoint(report, ipv4(5000));
  const v6 = endpoint(report, ipv6(5000));
  assert.equal(v4.tcp, undefined);
  assert.equal(v6.tcp.outcome, "refused");
  assert.deepEqual(v4.listeners, [
    { bind: { endpoint: wide4, pid: 201 }, match: "address-family-wildcard", process: { name: "app-v4", pid: 201 } },
    { bind: { endpoint: unspecified }, match: "unspecified-family-wildcard" },
  ]);
  assert.deepEqual(v6.listeners, [
    { bind: { endpoint: wide6, pid: 202 }, match: "address-family-wildcard" },
    { bind: { endpoint: unspecified }, match: "unspecified-family-wildcard" },
    { bind: { endpoint: conflicts, pid: 203 }, match: "exact" },
    { bind: { endpoint: conflicts, pid: 204 }, match: "exact" },
  ]);
});

test("a port on another local address stays visible without being attached to a loopback route", () => {
  const bind = { address: "192.0.2.11", port: 5000 };
  const report = scan({ domain: labSite, expectedPort: 5000 }, {
    routes: [route(labSite, ipv4(5000))],
    listeners: [{ endpoint: bind, pid: 111 }],
    pm2: [{ name: "outside-loopback", state: "observed", pid: 111, listeners: [bind] }],
    tcp: [{ target: ipv4(5000), outcome: "refused" }],
  });
  assert.equal(report.observations.listeners[0].endpoint.address, bind.address);
  assert.equal(report.observations.pm2[0].name, "outside-loopback");
  assert.deepEqual(endpoint(report, ipv4(5000)).listeners, []);
  assert.equal(endpoint(report, ipv4(5000)).tcp.outcome, "refused");
});
