import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const cli = process.env.DEPLOYLENS_TEST_CLI
  ? resolve(process.env.DEPLOYLENS_TEST_CLI)
  : fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const marker = "DEPLOYLENS_FAKE_SECRET";
const site = "api.example.test";

test("raw config, malformed includes, and HTTP headers and bodies stay out of both reports", async (t) => {
  const { config, pm2Home } = await temporaryConfig(t);
  const requests = [];
  const port = await listen(t, (req, res) => {
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, cookie: req.headers.cookie });
    res.setHeader("Set-Cookie", `fixture=${marker}_HEADER`);
    res.setHeader("Location", `/${marker}_REDIRECT`);
    res.statusCode = 302;
    res.end(`${marker}_BODY`);
  });
  await writeFile(join(config, "nginx.conf"), `
    # ${marker}_COMMENT
    http {
      include broken.conf;
      server {
        server_name ${site};
        location / {
          proxy_set_header Authorization "${marker}_DIRECTIVE";
          proxy_pass http://127.0.0.1:${port};
        }
      }
    }
  `);
  await writeFile(join(config, "broken.conf"), `server_name "${marker}_MALFORMED`);
  const options = ["--nginx-config-dir", config, "--domain", site];
  const noHealth = await scanJson(options, pm2Home);
  assert.equal(coverage(noHealth, "nginx").status, "partial");
  assert.match(coverage(noHealth, "nginx").reason, /Unrecognized syntax/u);
  assert.equal(coverage(noHealth, "http"), undefined);
  assert.equal(finding(noHealth, "DEP003"), "pass");
  assert.deepEqual(requests, []);

  const health = [...options, "--health-path", "/health"];
  const json = await scanJson(health, pm2Home);
  assert.equal(finding(json, "DEP006"), "warn");
  assert.equal(json.observations.http[0].statusCode, 302);
  const terminal = await scan(health, pm2Home);
  assert.equal(terminal.status, 0);
  assert.equal(terminal.stderr, "");
  assert.match(terminal.stdout, /HTTP health endpoint returned a redirect/u);
  assert.deepEqual(requests, Array.from({ length: 2 }, () => ({
    method: "GET", path: "/health", authorization: undefined, cookie: undefined,
  })));
  await assert.rejects(access(pm2Home), { code: "ENOENT" });
});

test("a large loopback scan prioritizes the expected port and marks omitted probes", { timeout: 25000 }, async (t) => {
  const { config, pm2Home } = await temporaryConfig(t);
  const sockets = new Set();
  let requests = 0;
  const ports = await Promise.all(Array.from({ length: 40 }, () => listen(t, () => { requests++; }, sockets)));
  await writeFile(join(config, "nginx.conf"), `http { ${ports.map((port, index) => `
    server { server_name site-${index}.example.test; location / { proxy_pass http://127.0.0.1:${port}; } }
  `).join("")} }`);
  const options = ["--nginx-config-dir", config];
  const expectedPort = ports.at(-1);
  const inventory = await scanJson(["port", String(expectedPort), ...options], pm2Home);
  assert.equal(inventory.topology.sites.length, 40);
  assert.equal(inventory.observations.tcp.length, 32);
  assert.deepEqual(inventory.observations.tcp[0].target, { address: "127.0.0.1", port: expectedPort });
  assert.equal(inventory.observations.tcp[0].outcome, "reachable");
  assert.equal(coverage(inventory, "tcp").status, "partial");
  assert.match(coverage(inventory, "tcp").reason, /target limit left 9 TCP target/u);
  assert.equal(requests, 0);

  const start = performance.now();
  const slow = await scanJson([...options, "--health-path", "/slow"], pm2Home);
  const duration = Math.round(performance.now() - start);
  t.diagnostic(`40-site slow scan finished in ${duration} ms`);
  assert.ok(duration < 10000, `Scan took ${duration} ms`);
  assert.equal(slow.summary.coverage, "partial");
  assert.equal(coverage(slow, "http").status, "partial");
  assert.match(coverage(slow, "http").reason, /probe budget left \d+ HTTP target/u);
  assert.ok(slow.observations.http.length > 0 && slow.observations.http.length < 32);
  assert.ok(slow.observations.http.every(({ outcome }) => outcome === "timeout"));
  assert.ok(requests > 0 && requests < 32);
  const deadline = performance.now() + 2000;
  while (sockets.size && performance.now() < deadline) await delay(25);
  assert.equal(sockets.size, 0, "Probe sockets should close when the CLI finishes.");
});

test("invalid argument text is absent from the CLI error", async () => {
  for (const args of [
    ["--domain", `${marker}.example.test`],
    ["--domain", "K.example.test"],
    ["--health-path", `/${marker}\u0085`],
    ["--health-path", `/${marker}\u202e`],
    ["--health-path", `/health?token=${marker}`],
    ["port", `5e3${marker}`],
    ["port", "5000", marker],
    [`--${marker}`],
  ]) {
    const result = await scan([...args, "--json"]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^DeployLens: /u);
  }
});

if (process.env.DEPLOYLENS_LAB === "1") {
  test("the Ubuntu lab stays healthy with normal and missing PM2 homes", { timeout: 25000 }, async (t) => {
    const { pm2Home } = await temporaryConfig(t);
    const daemonFile = join(process.env.PM2_HOME || join(homedir(), ".pm2"), "pm2.pid");
    const trackedFiles = [daemonFile, "/etc/nginx/nginx.conf", "/etc/nginx/conf.d/deploylens-lab.conf"];
    const before = await Promise.all(trackedFiles.map((file) => readFile(file)));
    const options = ["port", "5000", "--domain", site, "--health-path", "/health"];

    const start = performance.now();
    const normal = await scanJson(options);
    t.diagnostic(`Healthy VPS scan finished in ${Math.round(performance.now() - start)} ms`);
    assert.equal(coverage(normal, "pm2").status, "ok");
    assert.ok(normal.observations.pm2.some(({ name, state, listeners }) => name === "deploylens-api"
      && state === "observed" && listeners.some(({ port }) => port === 5000)));

    const withoutPm2 = await scanJson(options, pm2Home);
    assert.equal(coverage(withoutPm2, "pm2").status, "skipped");
    assert.equal(withoutPm2.summary.coverage, "partial");
    assert.deepEqual(withoutPm2.observations.pm2, []);
    for (const report of [normal, withoutPm2]) {
      assert.equal(finding(report, "DEP003"), "pass");
      assert.equal(finding(report, "DEP006"), "pass");
      assert.equal(finding(report, "DEP007"), "pass");
    }
    await assert.rejects(access(pm2Home), { code: "ENOENT" });
    const daemonPid = Number(before[0].toString("utf8").trim());
    assert.ok(Number.isSafeInteger(daemonPid) && daemonPid > 0);
    process.kill(daemonPid, 0);
    const after = await Promise.all(trackedFiles.map((file) => readFile(file)));
    for (const [index, contents] of after.entries()) {
      assert.ok(contents.equals(before[index]), `Lab file changed: ${trackedFiles[index]}`);
    }
  });
}

async function temporaryConfig(t) {
  const config = await mkdtemp(join(tmpdir(), "deploylens-robustness-"));
  t.after(() => rm(config, { recursive: true, force: true }));
  return { config, pm2Home: join(config, "no-pm2") };
}

async function listen(t, handleRequest, sockets) {
  const server = createServer(handleRequest);
  if (sockets) {
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((done) => {
    server.close(done);
    server.closeAllConnections();
  }));
  return server.address().port;
}

async function scan(args, pm2Home) {
  let result;
  try {
    const output = await execute(process.execPath, [cli, "scan", ...args], {
      timeout: 12000,
      env: pm2Home === undefined ? process.env : { ...process.env, PM2_HOME: pm2Home },
    });
    result = { ...output, status: 0 };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    result = { stdout: error.stdout, stderr: error.stderr, status: error.code };
  }
  assert.ok(!result.stdout.includes(marker) && !result.stderr.includes(marker), "A fake secret escaped into CLI output.");
  return result;
}

async function scanJson(args, pm2Home) {
  const result = await scan([...args, "--json"], pm2Home);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function coverage(report, name) {
  return report.coverage.find(({ collector }) => collector === name);
}

function finding(report, id) {
  return report.findings.find((entry) => entry.id === id)?.status;
}
