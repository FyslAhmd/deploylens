import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import test from "node:test";
import { collectNetworkProbes } from "../dist/network-probes.js";
import { getScanExitCode } from "../dist/scan-report.js";
import { runScan } from "../dist/scan.js";

function route(port, domain = "api.example.test", address = "127.0.0.1") {
  return {
    domain, location: "/", upstream: { address, port },
    source: { kind: "on-disk-config", file: "example.conf", line: 6 },
  };
}

async function listen(t, server, host = "127.0.0.1") {
  server.listen(0, host);
  await once(server, "listening");
  t.after(() => {
    return new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  });
  return server.address().port;
}

async function unusedPort() {
  const server = createTcpServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("automatic TCP checks deduplicate endpoints and send no HTTP without a health path", async (t) => {
  let requests = 0;
  const port = await listen(t, createServer((_req, res) => {
    requests++;
    res.end();
  }));
  const results = await collectNetworkProbes({ domain: "api.example.test" }, [
    route(port),
    route(port),
    route(8000, "other.example.test"),
    route(port, "api.example.test", "0.0.0.0"),
  ]);

  assert.equal(results.length, 1);
  assert.equal(results[0].status, "ok");
  assert.equal(results[0].facts.length, 1);
  assert.deepEqual(results[0].facts[0].target, { address: "127.0.0.1", port });
  assert.equal(results[0].facts[0].outcome, "reachable");
  assert.ok(results[0].facts[0].elapsedMs >= 0);
  assert.equal(requests, 0);
});

test("explicit expectations probe IPv4 and IPv6 separately and deduplicate the route", async (t) => {
  const port = await listen(t, createServer());
  const [tcp] = await collectNetworkProbes({ expectedPort: port }, [route(port)]);
  assert.deepEqual(tcp.facts.map(({ target }) => target), [
    { address: "127.0.0.1", port },
    { address: "::1", port },
  ]);
  assert.equal(tcp.facts[0].outcome, "reachable");
  assert.notEqual(tcp.facts[1].outcome, "reachable");
});

test("HTTP is skipped after a confirmed TCP refusal", async () => {
  const port = await unusedPort();
  const [tcp, http] = await collectNetworkProbes({ healthPath: "/health" }, [route(port)]);
  assert.equal(tcp.status, "ok");
  assert.equal(tcp.facts[0].outcome, "refused");
  assert.equal(http.status, "skipped");
  assert.match(http.reason, /confirmed reachable/iu);
  assert.deepEqual(http.facts, []);
});

test("health results report success, authentication, redirects and server errors separately", async (t) => {
  let code = 200;
  const requests = [];
  const port = await listen(t, createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, cookie: req.headers.cookie, auth: req.headers.authorization });
    res.statusCode = code;
    if (code === 302) res.setHeader("Location", "/redirected");
    res.end("body that the scanner should never report");
  }));
  const configured = [route(port)];
  const input = { healthPath: "/health" };

  for (const [status, findingStatus, title, exit] of [
    [200, "pass", /success/iu, 0],
    [401, "warn", /requires access/iu, 0],
    [403, "warn", /requires access/iu, 0],
    [302, "warn", /redirect/iu, 0],
    [500, "fail", /server error/iu, 1],
  ]) {
    code = status;
    const results = await collectNetworkProbes(input, configured);
    assert.equal(results[0].facts[0].outcome, "reachable");
    assert.equal(results[1].facts[0].statusCode, status);
    assert.equal(results[1].facts[0].path, "/health");
    assert.doesNotMatch(JSON.stringify(results), /redirected|scanner should never report/);

    const report = runScan(input, () => [{ collector: "nginx", status: "ok", facts: configured }, ...results]);
    const health = report.findings.find(({ id }) => id === "DEP006");
    assert.equal(health.status, findingStatus);
    assert.match(health.title, title);
    assert.equal(getScanExitCode(report), exit);
  }

  assert.deepEqual(requests, Array.from({ length: 5 }, () => ({
    method: "GET", path: "/health", cookie: undefined, auth: undefined,
  })));
});

test("an invalid health path is skipped without sending a request", async (t) => {
  const port = await listen(t, createServer(() => assert.fail("No HTTP request should be sent")));
  const [tcp, http] = await collectNetworkProbes({ healthPath: "//outside.example.test/" }, [route(port)]);
  assert.equal(tcp.facts[0].outcome, "reachable");
  assert.equal(http.status, "skipped");
  assert.match(http.reason, /invalid/iu);
});

test("a slow HTTP endpoint times out while its TCP port remains reachable", async (t) => {
  const port = await listen(t, createServer(() => {}));
  const [tcp, http] = await collectNetworkProbes({ healthPath: "/health" }, [route(port)], { httpTimeoutMs: 75 });
  assert.equal(tcp.facts[0].outcome, "reachable");
  assert.equal(http.status, "ok");
  assert.equal(http.facts[0].outcome, "timeout");
});

test("the shared budget marks in-flight and queued health checks as unchecked", async (t) => {
  let requests = 0;
  const handler = () => { requests++; };
  const first = await listen(t, createServer(handler));
  const second = await listen(t, createServer(handler));
  const [tcp, http] = await collectNetworkProbes(
    { healthPath: "/health" },
    [route(first), route(second)],
    { concurrency: 1, budgetMs: 350, httpTimeoutMs: 1000 },
  );
  assert.equal(tcp.facts.length, 2);
  assert.equal(http.status, "skipped");
  assert.match(http.reason, /budget.*2 HTTP targets?/iu);
  assert.equal(requests, 1);
});

test("the HTTP batch respects its concurrency limit", async (t) => {
  let active = 0;
  let peak = 0;
  const handle = (_req, res) => {
    peak = Math.max(peak, ++active);
    setTimeout(() => {
      active--;
      res.end();
    }, 25);
  };
  const ports = await Promise.all(Array.from({ length: 3 }, () => listen(t, createServer(handle))));
  const [, http] = await collectNetworkProbes({ healthPath: "/health" }, ports.map((port) => route(port)), { concurrency: 2 });
  assert.equal(http.facts.length, 3);
  assert.equal(peak, 2);
});

test("an already exhausted budget produces a skipped TCP collector", async () => {
  const [tcp] = await collectNetworkProbes({ expectedPort: 5000 }, [], { budgetMs: 0 });
  assert.equal(tcp.status, "skipped");
  assert.match(tcp.reason, /budget.*2 TCP targets?/iu);
  assert.deepEqual(tcp.facts, []);
});
