import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectNginxRoutes } from "../dist/nginx-routes.js";
import { loadNginxConfig } from "../dist/nginx-config.js";
import { runScan } from "../dist/scan.js";

async function setup(t) {
  const temp = await mkdtemp(join(tmpdir(), "deploylens-nginx-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const configDir = join(temp, "nginx");
  for (const directory of ["conf.d", "sites-available", "sites-enabled", "snippets"]) {
    await mkdir(join(configDir, directory), { recursive: true });
  }

  const copy = (name, destination) =>
    copyFile(new URL(`./fixtures/nginx/${name}`, import.meta.url), join(configDir, destination));
  await copy("nginx.conf", "nginx.conf");
  await copy("lab.conf", "conf.d/lab.conf");
  return { temp, configDir, copy };
}

function productionDump({ unrelated = false, omitTls = false } = {}) {
  const files = [
    ["/opt/nginx/main.conf", "http { include vhosts/*.site; }"],
    ["/opt/nginx/vhosts/store.site", `server {
  server_name store.example.test www.store.example.test;
  listen 443 ssl;
  listen [::]:443 ssl ipv6only=on;
  include /opt/certs/tls.conf;
  location / { proxy_pass http://127.0.0.1:3000; }
}
server {
  listen 80;
  listen [::]:80;
  server_name store.example.test www.store.example.test;
  if ($host = store.example.test) { return 301 https://$host$request_uri; }
  return 404;
}`],
  ];
  if (!omitTls) files.push(["/opt/certs/tls.conf", "ssl_protocols TLSv1.2 TLSv1.3; # PRIVATE_TLS_NOTE"]);
  if (unrelated) files.push(["/opt/nginx/vhosts/other.site", "server { listen 443 ssl; server_name other.example.test; location / { proxy_pass http://$backend; } }"]);
  return files.map(([file, content]) => `# configuration file ${file}:\n${content}\n\n`).join("");
}

function dumpRunner(stdout) {
  return async (command, args) => {
    assert.equal(command, "/usr/sbin/nginx");
    assert.deepEqual(args, ["-T", "-e", "stderr"]);
    return { ok: true, stdout, stderr: "PRIVATE_NGINX_DIAGNOSTIC" };
  };
}

test("default discovery finds an HTTPS proxy through a custom site file and external TLS include", async () => {
  const result = await collectNginxRoutes({ run: dumpRunner(productionDump()) });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.facts.map(({ domain }) => domain), ["store.example.test", "www.store.example.test"]);
  assert.deepEqual(result.facts[0].source, { kind: "on-disk-config", file: "/opt/nginx/vhosts/store.site", line: 6 });
  const report = runScan({ expectedPort: 3000 }, () => [result, {
    collector: "tcp", status: "ok", facts: [{ target: result.facts[0].upstream, outcome: "reachable" }],
  }]);
  assert.ok(report.findings.some(({ id, status }) => id === "DEP001" && status === "pass"));
  assert.ok(report.findings.some(({ id, status }) => id === "DEP003" && status === "pass"));
  assert.ok(!report.findings.some(({ id }) => id === "COV001"));
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_/u);
});

test("domain coverage excludes an unrelated unsupported site but retains an unresolved include", async () => {
  const run = dumpRunner(productionDump({ unrelated: true }));
  const broad = await collectNginxRoutes({ run });
  assert.equal(broad.status, "partial");
  assert.match(broad.reason, /other\.site:1.*proxy_pass/u);

  const domain = "store.example.test";
  const focused = await collectNginxRoutes({ run, domain });
  assert.equal(focused.status, "ok");
  assert.deepEqual(focused.facts.map((route) => route.domain), [domain]);

  const incomplete = await collectNginxRoutes({ domain, run: dumpRunner(productionDump({ omitTls: true })) });
  assert.equal(incomplete.status, "skipped");
  assert.match(incomplete.reason, /missing from the Nginx dump.*store\.site:5/u);
});

test("a named upstream resolves when it has exactly one literal loopback member", async () => {
  const run = dumpRunner(productionDump()
    .replace("http { include", "http { upstream app_pool { server 127.0.0.1:3000; } include")
    .replace("http://127.0.0.1:3000", "http://app_pool"));
  const result = await collectNginxRoutes({ run });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.facts[0].upstream, { address: "127.0.0.1", port: 3000 });
});

test("collects two exact sites through stock includes and preserves source locations", async (t) => {
  const { configDir, copy } = await setup(t);
  await copy("second.conf", "sites-available/second.conf");
  await symlink("../sites-available/second.conf", join(configDir, "sites-enabled/second.conf"));

  assert.deepEqual(await collectNginxRoutes({ configDir }), {
    collector: "nginx",
    status: "ok",
    facts: [
      {
        domain: "api.example.test",
        location: "/",
        upstream: { address: "127.0.0.1", port: 5000 },
        source: { kind: "on-disk-config", file: join(configDir, "conf.d/lab.conf"), line: 8 },
      },
      {
        domain: "second.example.test",
        location: "/",
        upstream: { address: "::1", port: 6000 },
        source: { kind: "on-disk-config", file: join(configDir, "sites-enabled/second.conf"), line: 6 },
      },
    ],
  });
});

test("resolves relative include paths from the config root and preserves the included proxy source", async (t) => {
  const { configDir } = await setup(t);
  await writeFile(join(configDir, "conf.d/lab.conf"), `
    server {
      server_name api.example.test www.api.example.test;
      location / {
        include snippets/proxy?.conf;
      }
    }
  `);
  const source = join(configDir, "snippets/proxy1.conf");
  await writeFile(source, "# local app\nproxy_pass http://127.0.0.1:5000;\n");

  const result = await collectNginxRoutes({ configDir });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.facts.map((route) => route.domain), ["api.example.test", "www.api.example.test"]);
  assert.deepEqual(result.facts[0].source, { kind: "on-disk-config", file: source, line: 2 });
});

test("a missing include inside a location leaves other sites available", async (t) => {
  const { configDir } = await setup(t);
  await writeFile(join(configDir, "conf.d/incomplete.conf"), `
    server {
      server_name incomplete.example.test;
      location / {
        include snippets/missing.conf;
        proxy_pass http://127.0.0.1:5600;
      }
    }
  `);

  const result = await collectNginxRoutes({ configDir });
  assert.equal(result.status, "partial");
  assert.match(result.reason, /included config is missing/iu);
  assert.deepEqual(result.facts.map((route) => route.domain), ["api.example.test"]);
});

test("a duplicate exact name on overlapping listeners is skipped even if one server is static", async (t) => {
  const { configDir } = await setup(t);
  await writeFile(join(configDir, "conf.d/duplicate.conf"), `
    server {
      listen 127.0.0.1:8080;
      server_name api.example.test;
      location / { return 200; }
    }
  `);

  const result = await collectNginxRoutes({ configDir });
  assert.equal(result.status, "skipped");
  assert.match(result.reason, /duplicate.*ambiguous/iu);
  assert.deepEqual(result.facts, []);
});

test("unsupported routing is skipped while a separate simple route remains available", async (t) => {
  const { configDir } = await setup(t);
  const root = "location / { proxy_pass http://127.0.0.1:5001; }";
  const cases = [
    "location / { proxy_pass http://app_pool; }",
    "location / { proxy_pass http://127.0.0.1:${port}; }",
    `location ~ ^/ { return 200; } ${root}`,
    `location = / { return 200; } ${root}`,
    `rewrite ^ /somewhere last; ${root}`,
    `${root} ${root}`,
    "location / { proxy_pass http://127.0.0.1:65536; }",
    "location / { proxy_pass http://127.0.0.1:5001/; }",
  ];
  await writeFile(join(configDir, "conf.d/unsupported.conf"), cases.map((value, index) =>
    `server { server_name case-${index}.example.test; ${value} }`,
  ).join("\n"));

  const result = await collectNginxRoutes({ configDir });
  assert.equal(result.status, "partial");
  assert.match(result.reason, /unsupported or incomplete routing/iu);
  assert.deepEqual(result.facts.map((route) => route.domain), ["api.example.test"]);
});

test("an external include and an escaping symlink are both skipped", async (t) => {
  const { temp, configDir } = await setup(t);
  const outside = join(temp, "outside.conf");
  await writeFile(outside, "server { server_name external.example.test; location / { proxy_pass http://127.0.0.1:5010; } }");
  await writeFile(join(configDir, "conf.d/link.conf"), `include "${outside}";\n`);
  await symlink(outside, join(configDir, "sites-enabled/outside.conf"));

  const result = await collectNginxRoutes({ configDir });
  assert.equal(result.status, "partial");
  assert.match(result.reason, /include outside/iu);
  assert.match(result.reason, /symlink outside/iu);
  assert.deepEqual(result.facts.map((route) => route.domain), ["api.example.test"]);
});

test("the file reader accounts for an external Certbot include only after checking its directives", async (t) => {
  const { temp, configDir } = await setup(t);
  const options = join(await realpath(temp), "options-ssl-nginx.conf");
  await writeFile(join(configDir, "conf.d/lab.conf"), `
server {
  listen 443 ssl;
  server_name app.example.test;
  include ${options};
  location / { proxy_pass http://127.0.0.1:3000; }
}
`);

  await writeFile(options, `
# Certbot TLS configuration
ssl_session_cache shared:certbot:10m;
ssl_session_timeout 1440m;
ssl_session_tickets off;
ssl_protocols TLSv1.2 TLSv1.3;
ssl_prefer_server_ciphers off;
ssl_ciphers "TLS-example";
`);
  const verified = await loadNginxConfig(configDir, undefined, options);
  assert.equal(verified.limitations.size, 0);
  const server = verified.directives.find(({ name }) => name === "http").children.find(({ name }) => name === "server");
  assert.deepEqual(server.children.map(({ name }) => name), ["listen", "server_name", "location"]);

  for (const directive of ["return 301 /elsewhere;", "include /tmp/routing.conf;", "ssl_protocols { return 403; }"]) {
    await writeFile(options, `ssl_session_tickets off;\n${directive}\n`);
    const rejected = await loadNginxConfig(configDir, undefined, options);
    assert.match([...rejected.limitations].join(" "), /outside the supported TLS settings.*lab\.conf:5/u);
    const block = rejected.directives.find(({ name }) => name === "http").children.find(({ name }) => name === "server");
    assert.ok(block.children.some(({ name }) => name === "include"));
  }

  await rm(options);
  const missing = await loadNginxConfig(configDir, undefined, options);
  assert.match([...missing.limitations].join(" "), /included config is missing.*lab\.conf:5/u);
});

test("cycles and oversized files are bounded without exposing raw config", async (t) => {
  const { configDir } = await setup(t);
  await writeFile(join(configDir, "conf.d/cycle.conf"), "include snippets/cycle.conf;\n");
  await writeFile(join(configDir, "snippets/cycle.conf"), "include conf.d/cycle.conf;\n");
  await writeFile(join(configDir, "conf.d/oversized.conf"), "#" + "x".repeat(256 * 1024));

  const result = await collectNginxRoutes({ configDir });
  assert.equal(result.status, "partial");
  assert.match(result.reason, /include cycle/iu);
  assert.match(result.reason, /size limit/iu);
  assert.deepEqual(result.facts.map((route) => route.domain), ["api.example.test"]);
});

test("a missing or malformed root config is skipped and a valid empty inventory is ok", async (t) => {
  const { configDir } = await setup(t);
  const missing = await collectNginxRoutes({ configDir: join(configDir, "missing") });
  assert.equal(missing.status, "skipped");
  assert.match(missing.reason, /root config is missing/iu);

  const root = join(configDir, "nginx.conf");
  await writeFile(root, "http { server { secret unclosed;");
  const malformed = await collectNginxRoutes({ configDir });
  assert.equal(malformed.status, "skipped");
  assert.match(malformed.reason, /unrecognized syntax/iu);
  assert.doesNotMatch(JSON.stringify(malformed), /secret/iu);

  await writeFile(root, "http { }\n");
  assert.deepEqual(await collectNginxRoutes({ configDir }), {
    collector: "nginx", status: "ok", facts: [],
  });
});
