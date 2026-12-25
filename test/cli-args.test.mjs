import assert from "node:assert/strict";
import test from "node:test";
import { parseCliArgs } from "../dist/cli-args.js";

test("both scan forms target the same command with different inputs", () => {
  assert.deepEqual(parseCliArgs(["scan"]), {
    kind: "scan",
    options: { json: false },
  });
  assert.deepEqual(parseCliArgs([
    "scan", "port", "5000", "--domain", "API.EXAMPLE.TEST.", "--health-path", "/health", "--json",
  ]), {
    kind: "scan",
    options: { expectedPort: 5000, domain: "api.example.test", healthPath: "/health", json: true },
  });
});

test("the parser keeps help and version commands separate from scans", () => {
  assert.deepEqual(parseCliArgs([]), { kind: "help", scope: "general" });
  assert.deepEqual(parseCliArgs(["scan", "--help"]), { kind: "help", scope: "scan" });
  assert.deepEqual(parseCliArgs(["--version"]), { kind: "version" });
});

test("ports accept both decimal boundaries and reject invalid values", () => {
  for (const port of [1, 65535]) {
    assert.equal(parseCliArgs(["scan", "port", String(port)]).options.expectedPort, port);
  }
  for (const port of ["0", "65536", "5.5", "5e3", ""]) {
    assert.throws(() => parseCliArgs(["scan", "port", port]), /1 through 65535/);
  }
});

test("malformed command syntax, hostnames, and health paths are rejected", () => {
  assert.throws(() => parseCliArgs(["scan", "port"]), /scan port <port>/);
  assert.throws(() => parseCliArgs(["scan", "port", "5000", "extra"]), /scan port <port>/);
  assert.throws(() => parseCliArgs(["scan", "--unknown"]), /Unknown option/);
  assert.throws(() => parseCliArgs(["scan", "--domain", "*.example.test"]), /exact hostname/);
  for (const path of ["//other.test/health", "/health?full=yes", "/health#status", "http://other.test"]) {
    assert.throws(() => parseCliArgs(["scan", "--health-path", path]), /local path/);
  }
});

test("alternate Nginx configuration roots must be explicit absolute paths", () => {
  const parsed = parseCliArgs(["scan", "--nginx-config-dir", "/tmp/lab files"]);
  assert.equal(parsed.options.nginxConfigDir, "/tmp/lab files");
  assert.throws(() => parseCliArgs(["scan", "--nginx-config-dir", "./lab"]), /absolute local directory/u);
  assert.throws(() => parseCliArgs(["scan", "--nginx-config-dir", "/tmp/lab\u001b"]), /absolute local directory/u);
  assert.throws(() => parseCliArgs(["--nginx-config-dir", "/tmp/lab"]), /Use scan/u);
});
