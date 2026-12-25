# DeployLens

DeployLens is a read-only CLI for troubleshooting deployments on Ubuntu. Run it on the server to see which Nginx routes point to reachable local ports, what TCP listeners are present, and which listener owners it can verify through PM2. The report shows the evidence behind each finding and suggests what to check next.

## Requirements

- **Ubuntu and Node.js.** The first release targets Ubuntu 22.04 LTS or newer with Node.js 22 or 24. The live lab was verified on Ubuntu 26.04.1 LTS with Node.js 22.24.0, npm 12.2.3, and Nginx 1.28.3. The local test suite also ran on macOS with Node.js 24.20.0.
- **Listener inventory.** Ubuntu's `ss` command comes from `iproute2`. Restricted visibility can hide listener PIDs.
- **Nginx and PM2.** These are optional collectors. The verified lab uses a simple Nginx reverse proxy and a same-user PM2 app in fork mode. The PM2 collector tests also use a PM2 7.0.0 fixture. Run as the Unix user that owns the PM2 app to see its process association when the listener PID is visible. PM2 verification uses `ps` from `procps`.

## Quick start

After `0.1.0` is published, SSH into the Ubuntu server that runs your app and install DeployLens in a directory owned by your normal user. The `PATH` line makes the local executable available in your current shell.

```bash
mkdir -p ~/deploylens-check
cd ~/deploylens-check
npm install deploylens@0.1.0
export PATH="$PWD/node_modules/.bin:$PATH"
deploylens --version
```

Start with a scan of supported local routes and services. If your app is supposed to listen on port `5000`, the second command runs the same scan and also checks that expected port on IPv4 and IPv6 loopback. DeployLens compares the expected port with the configured upstream when it can select a single route with complete route coverage.

```bash
deploylens scan
deploylens scan port 5000
```

Replace the example hostname and path with your deployment's values. `--domain` focuses the report on an exact Nginx hostname. `--health-path` opts into a direct HTTP request to a reachable loopback endpoint. `--json` writes a single JSON report to stdout for use in scripts.

```bash
deploylens scan port 5000 --domain api.example.test --health-path /health
deploylens scan port 5000 --domain api.example.test --health-path /health --json > report.json
```

The default configuration directory is `/etc/nginx`. If you use a different layout, pass `--nginx-config-dir /absolute/path` with the directory containing `nginx.conf`.

## Read the report

This excerpt uses a synthetic hostname, app name, and PID. The Nginx configuration on disk points to port `5000`, the TCP probe connected, and the health path returned HTTP 200. PM2 and socket evidence link an observed app process to the listener. The configured port comparison was skipped because route coverage was partial.

```text
DeployLens live scan

3 checks passed. Collector coverage is partial.

[SKIP] DEP001 The expected port could not be compared to a single configured route
  Evidence: Expected application port: 5000.
  Evidence: Nginx route coverage is incomplete.
  Evidence: Candidate domains: api.example.test.
[SKIP] COV001 Nginx route coverage is partial
  Evidence: An Nginx include outside the configuration directory was skipped.
[PASS] DEP003 api.example.test — configured upstream is reachable
  Evidence: Nginx configuration on disk (/etc/nginx/conf.d/api.conf:6) points / to 127.0.0.1:5000.
  Evidence: A TCP connection to 127.0.0.1:5000 succeeded.
[PASS] DEP007 Expected port 5000 is reachable on IPv4 loopback
  Evidence: TCP probe to 127.0.0.1:5000: reachable.
  Evidence: TCP probe to [::1]:5000: refused.
  Evidence: Listener observed at 127.0.0.1:5000 with PID 12345.
[PASS] DEP006 HTTP health endpoint returned success
  Evidence: GET http://127.0.0.1:5000/health returned HTTP 200.

Checks: 3 passed, 0 warned, 0 failed, 2 skipped
Collector coverage: partial

PM2 processes:
  example-api — observed PID 12345 → 127.0.0.1:5000
```

### Skipped checks

| Coverage ID | What to check |
| --- | --- |
| `COV001` Nginx routes | Review which config directory is being read, whether the files are readable, and whether the route uses a supported form. Partial route inventory can prevent a port comparison even if a visible route is reachable. |
| `COV002` TCP listeners | Check that `ss` is available and the current user can see the relevant socket evidence. PID visibility affects process associations. |
| `COV003` PM2 processes | Run the scan as the PM2 app's owner and check that it can read the app and daemon PID files. Other checks can still run. |
| `COV004` TCP probes | Check whether there are supported loopback targets. Focus the scan with `--domain` or prioritize an expected port if limits left targets unchecked. |
| `COV005` HTTP health probes | Check whether the app is reachable over TCP first. When time is exhausted, focus the scan on your app's domain or port. HTTP probes run only when you supply `--health-path`. |

If several routes are candidates for the expected port, supply `--domain` to narrow the scan. When Nginx's configuration matches the expected port and the connection is refused, check the application listener. A confirmed port mismatch and refusal for the same route appear together in the terminal report.

### Exit codes and JSON

| Code | Meaning |
| --- | --- |
| `0` | The scan collected usable evidence and no check failed. Warnings, skips, and partial coverage can still appear. |
| `1` | At least one check failed and the scan collected usable evidence. |
| `2` | Invalid usage or a scan with no usable evidence. Invalid usage writes its message to stderr. |

JSON uses `schemaVersion: 1` and `probeSource: "local-loopback"`. Use `coverage` to see which collectors had usable evidence, `findings` to inspect each check, and `topology` to map sites to their upstream and listener evidence. The report can contain hostnames, configuration paths, and process IDs. Review those fields before sharing it.

## Scope and limits

- Supported Nginx routes use an exact hostname and a simple root `location /` that proxies to `http://127.0.0.1:<port>` or `http://[::1]:<port>`. Named upstream pools, variable targets, rewrites, and regex locations can leave coverage incomplete. Nginx observations describe the files on disk. A running worker may still be using a previous configuration.
- TCP and opt-in HTTP probes use loopback, share a five-second budget, and run up to four at a time. A scan probes at most 32 distinct loopback endpoints, with the expected port first when supplied. Public URLs, DNS, TLS, firewall reachability, and container networking are outside the first release scope.
- Process associations use the current user's supported PM2 PID layout and a matching listener PID. A limited socket inventory can leave ownership unverified. Other process managers are outside the first release scope.

## Develop locally

```bash
npm ci
npm test
node dist/cli.js --help
```

`npm test` builds the CLI and runs the test suite. Live Linux listener and PM2 observations are available on Ubuntu. The suite also exercises local HTTP and TCP fixtures on macOS.

## License

[MIT](LICENSE)
