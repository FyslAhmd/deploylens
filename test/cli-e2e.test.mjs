import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const cli = process.env.DEPLOYLENS_TEST_CLI
  ? resolve(process.env.DEPLOYLENS_TEST_CLI)
  : fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const useNginx = process.env.DEPLOYLENS_LAB_NGINX === "1";
const exerciseDir = process.env.DEPLOYLENS_EXERCISE_DIR;
const labSite = "api.example.test";
const otherSite = "second.example.test";

test("built CLI deployment checks", { timeout: 45000 }, async (t) => {
  if (useNginx)
    assert.notEqual(
      process.getuid?.(),
      0,
      "Run the isolated Nginx test as a regular user.",
    );
  const work = await mkdtemp(join(tmpdir(), "deploylens-cli-lab-"));
  const servers = new Set();
  let nginx;

  t.after(async () => {
    try {
      await nginx?.stop();
      await Promise.all([...servers].map(closeServer));
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  async function startBackend() {
    const server = createServer((req, res) => {
      if (req.url === "/slow") return; // Timeout deterministically: keep the connection open without headers.
      res.statusCode =
        req.url === "/error" ? 500 : req.url === "/protected" ? 401 : 200;
      res.end("isolated test response");
    });
    await bind(server);
    servers.add(server);
    return server;
  }

  const app = await startBackend();
  const secondApp = await startBackend();
  const stoppedApp = await startBackend();
  const appPort = app.address().port;
  const secondPort = secondApp.address().port;
  const stoppedPort = stoppedApp.address().port;
  const temporarilyReserved = await bind(createServer());
  servers.add(temporarilyReserved);
  const unusedPort = temporarilyReserved.address().port;
  const frontend = await bind(createServer());
  servers.add(frontend);
  const frontendPort = frontend.address().port;
  await closeServer(temporarilyReserved);
  servers.delete(temporarilyReserved);
  await closeServer(frontend);
  servers.delete(frontend);
  const config = join(work, "nginx.conf");
  const missingPm2Home = join(work, "no-pm2");

  async function writeConfig(
    marker,
    port,
    { second = false, namedUpstream = false } = {},
  ) {
    const server = (name, target) => `
      server {
        listen 127.0.0.1:${frontendPort};
        server_name ${name};
        add_header X-DeployLens-Lab ${marker} always;
        location / { proxy_pass http://${target}; }
      }`;

    await writeFile(
      config,
      `
      daemon off;
      worker_processes 1;
      pid lab.pid;
      lock_file lab.lock;
      error_log lab-error.log;
      events { worker_connections 128; }
      http {
        access_log off;
        client_body_temp_path client-body;
        proxy_temp_path proxy;
        fastcgi_temp_path fastcgi;
        uwsgi_temp_path uwsgi;
        scgi_temp_path scgi;
        proxy_connect_timeout 500ms;
        ${namedUpstream ? `upstream lab_pool { server 127.0.0.1:${port}; server 127.0.0.1:${secondPort} backup; }` : ""}
        ${server(labSite, namedUpstream ? "lab_pool" : `127.0.0.1:${port}`)}
        ${second ? server(otherSite, `127.0.0.1:${secondPort}`) : ""}
      }
    `,
    );
  }

  async function applyConfig(marker, status) {
    if (!useNginx) return;
    const args = ["-p", work + "/", "-c", config, "-e", "stderr"];
    await execute("nginx", ["-t", ...args], { timeout: 5000 });
    if (!nginx) nginx = startNginx(args);
    else nginx.reload();
    await nginx.waitFor(frontendPort, { host: labSite, marker, status });
  }

  async function scan(args, { status, json = true }) {
    const command = [cli, "scan", "--nginx-config-dir", work, ...args];
    if (json) command.push("--json");
    const result = await runCli(command, work, missingPm2Home);
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.equal(result.stderr, "");
    return json ? JSON.parse(result.stdout) : result.stdout;
  }

  const focused = ["--domain", labSite];
  const expected = (port) => ["port", String(port), ...focused];
  const check = (report, id) =>
    report.findings.find((finding) => finding.id === id)?.status;

  await t.test(
    "healthy route: correct port, reachable TCP, and HTTP 200",
    async () => {
      await writeConfig("healthy", appPort);
      await applyConfig("healthy", 200);
      const report = await scan(
        [...expected(appPort), "--health-path", "/health"],
        { status: 0 },
      );
      assert.equal(report.probeSource, "local-loopback");
      assert.equal(report.input.nginxConfigDir, work);
      assert.deepEqual(
        ["DEP001", "DEP003", "DEP006", "DEP007"].map((id) => check(report, id)),
        ["pass", "pass", "pass", "pass"],
      );
      assert.equal(report.observations.http[0].statusCode, 200);
    },
  );

  await t.test(
    "disk-only edit: scanner sees the wrong port while a running proxy stays healthy",
    async () => {
      await writeConfig("wrong-port", unusedPort);
      if (nginx)
        await nginx.waitFor(frontendPort, {
          host: labSite,
          marker: "healthy",
          status: 200,
        });
      const report = await scan(expected(appPort), { status: 1 });
      assert.equal(check(report, "DEP001"), "fail");
      assert.equal(check(report, "DEP003"), "fail");
      assert.equal(check(report, "DEP007"), "pass");
      assert.equal(
        report.topology.sites[0].routes[0].source.kind,
        "on-disk-config",
      );
      assert.equal(
        report.topology.sites[0].routes[0].upstream.port,
        unusedPort,
      );
    },
  );

  await t.test(
    "wrong proxy port: terminal groups the mismatch and refusal, then leads with a next step",
    async () => {
      await applyConfig("wrong-port", 502);
      const broad = await scan([], { status: 1 });
      assert.equal(check(broad, "DEP001"), undefined);
      assert.equal(check(broad, "DEP003"), "fail");
      const terminal = await scan(expected(appPort), {
        status: 1,
        json: false,
      });
      assert.match(terminal, /^DeployLens · Port \d+ · api\.example\.test\n\n✓ TCP/u);
      assert.match(terminal, /✗ Nginx +api\.example\.test points to port \d+ instead of \d+\. The connection was refused\./u);
      assert.match(terminal, /Next check +Verify whether the on-disk Nginx route/u);
      assert.doesNotMatch(terminal, /DEP00|nginx\.conf|PID/u);
      const verbose = await scan([...expected(appPort), "--verbose"], {
        status: 1,
        json: false,
      });
      assert.match(
        verbose,
        /^DeployLens live scan\n\n\[FAIL\] DEP003 \+ DEP001 .*\n  Next step: Verify whether the on-disk Nginx route/u,
      );
      assert.match(
        verbose,
        new RegExp(`127\\.0\\.0\\.1:${unusedPort} was refused`, "u"),
      );
      assert.ok(verbose.includes(`Nginx configuration directory: ${work}`));
      await saveExerciseReport("wrong-port", appPort, verbose);
    },
  );

  await t.test(
    "stopped app: correct configured port and a refused upstream are separate findings",
    async () => {
      await closeServer(stoppedApp);
      servers.delete(stoppedApp);
      await writeConfig("stopped", stoppedPort);
      await applyConfig("stopped", 502);
      const report = await scan(expected(stoppedPort), { status: 1 });
      assert.equal(check(report, "DEP001"), "pass");
      assert.equal(check(report, "DEP003"), "fail");
      assert.equal(
        report.observations.tcp.find(
          ({ target }) => target.address === "127.0.0.1",
        ).outcome,
        "refused",
      );
      const terminal = await scan([...expected(stoppedPort), "--verbose"], { status: 1, json: false });
      assert.match(
        terminal,
        /^DeployLens live scan\n\n\[FAIL\] DEP003 [^\n]+\n  Next step: Check whether the intended service/u,
      );
      await saveExerciseReport("stopped-app", stoppedPort, terminal);
    },
  );

  await t.test(
    "two sites: an unqualified port scan lists candidates and an exact domain selects a route",
    async () => {
      await writeConfig("two-sites", appPort, { second: true });
      await applyConfig("two-sites", 200);
      if (nginx)
        await nginx.waitFor(frontendPort, {
          host: otherSite,
          marker: "two-sites",
          status: 200,
        });
      const broad = await scan(["port", String(appPort)], { status: 0 });
      assert.equal(
        broad.topology.expectedPort.comparison.reason,
        "ambiguous-routes",
      );
      assert.deepEqual(broad.topology.expectedPort.candidateDomains, [
        labSite,
        otherSite,
      ]);
      const report = await scan(expected(appPort), { status: 0 });
      assert.equal(check(report, "DEP001"), "pass");
      assert.deepEqual(
        report.topology.sites.map(({ domain }) => domain),
        [labSite],
      );
    },
  );

  await t.test(
    "missing PM2 home: TCP and HTTP are still available",
    async () => {
      const report = await scan(
        [...expected(appPort), "--health-path", "/health"],
        { status: 0 },
      );
      assert.equal(check(report, "COV003"), "skip");
      assert.equal(check(report, "DEP003"), "pass");
      assert.equal(check(report, "DEP006"), "pass");
      assert.deepEqual(report.observations.pm2, []);
      await assert.rejects(access(missingPm2Home), { code: "ENOENT" });
    },
  );

  await t.test(
    "unsupported route: an upstream pool with multiple members leaves the expected port reachable",
    async () => {
      await writeConfig("unsupported", appPort, { namedUpstream: true });
      await applyConfig("unsupported", 200);
      const report = await scan(expected(appPort), { status: 0 });
      assert.equal(check(report, "COV001"), "skip");
      assert.equal(check(report, "DEP001"), "skip");
      assert.equal(check(report, "DEP007"), "pass");
      assert.ok(
        report.observations.tcp.some(({ outcome }) => outcome === "reachable"),
      );
    },
  );

  await t.test(
    "HTTP 500 fails independently and 401 leaves health unverified",
    async () => {
      await writeConfig("restored", appPort);
      await applyConfig("restored", 200);
      for (const [path, statusCode, exitCode, status] of [
        ["/error", 500, 1, "fail"],
        ["/protected", 401, 0, "warn"],
      ]) {
        if (nginx)
          await nginx.waitFor(frontendPort, {
            host: labSite,
            marker: "restored",
            status: statusCode,
            path,
          });
        const report = await scan([...focused, "--health-path", path], {
          status: exitCode,
        });
        assert.equal(check(report, "DEP003"), "pass");
        assert.equal(check(report, "DEP006"), status);
        assert.equal(report.observations.http[0].statusCode, statusCode);
      }
    },
  );

  await t.test(
    "a backend that withholds HTTP headers times out and leaves TCP reachable",
    async () => {
      const report = await scan([...focused, "--health-path", "/slow"], {
        status: 0,
      });
      assert.equal(check(report, "DEP003"), "pass");
      assert.equal(check(report, "DEP006"), "warn");
      assert.equal(report.observations.http[0].outcome, "timeout");
    },
  );

  await t.test("invalid input exits 2 with stderr only", async () => {
    const result = await runCli(
      [cli, "scan", "port", "65536", "--json"],
      work,
      missingPm2Home,
    );
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /1 through 65535/u);
  });
});

async function saveExerciseReport(scenario, port, terminal) {
  if (exerciseDir) {
    await writeFile(join(exerciseDir, `${scenario}.json`), JSON.stringify({ port, terminal }), { mode: 0o600 });
  }
}

async function bind(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

function closeServer(server) {
  return new Promise((done) => {
    server.close(done);
    server.closeAllConnections?.();
  });
}

async function runCli(args, cwd, pm2Home) {
  try {
    const output = await execute(process.execPath, args, {
      cwd,
      timeout: 8000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, PM2_HOME: pm2Home },
    });
    return { ...output, status: 0 };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { stdout: error.stdout, stderr: error.stderr, status: error.code };
  }
}

function startNginx(args) {
  const child = spawn("nginx", args, { stdio: ["ignore", "ignore", "pipe"] });
  let exit;
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-2048);
  });
  const done = new Promise((finish) => {
    child.once("error", (error) => {
      exit = String(error);
      finish();
    });
    child.once("exit", (code, signal) => {
      exit = String(code ?? signal);
      finish();
    });
  });

  return {
    reload() {
      assert.equal(exit, undefined, stderr);
      assert.ok(
        child.kill("SIGHUP"),
        "Unable to reload the isolated Nginx process.",
      );
    },
    async stop() {
      if (exit === undefined) child.kill("SIGTERM");
      await done;
    },
    async waitFor(port, { host, marker, status, path = "/health" }) {
      const deadline = Date.now() + 5000;
      let last = "";
      while (Date.now() < deadline) {
        assert.equal(exit, undefined, stderr);
        try {
          const { stdout } = await execute(
            "curl",
            [
              "--noproxy",
              "*",
              "--max-time",
              "1",
              "-sS",
              "-D",
              "-",
              "-o",
              "/dev/null",
              "-H",
              `Host: ${host}`,
              `http://127.0.0.1:${port}${path}`,
            ],
            { timeout: 1500 },
          );
          const code = Number(/^HTTP\/\S+ (\d{3})/u.exec(stdout)?.[1]);
          const config = /^x-deploylens-lab:\s*([^\r\n]+)/imu
            .exec(stdout)?.[1]
            ?.trim();
          if (code === status && config === marker) return;
          last = `HTTP ${code}, config ${config}`;
        } catch (error) {
          last = String(error.stderr || error.message).trim();
        }
        await delay(40);
      }
      assert.fail(
        `Expected HTTP ${status} from config ${marker}. Last response: ${last}. ${stderr}`,
      );
    },
  };
}
