import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectNginxRoutes } from "../dist/nginx-routes.js";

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

test("a duplicate exact name is skipped even when its other server is static", async (t) => {
  const { configDir } = await setup(t);
  await writeFile(join(configDir, "conf.d/duplicate.conf"), `
    server {
      listen 127.0.0.1:8081;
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
