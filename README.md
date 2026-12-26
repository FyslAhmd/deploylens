# DeployLens

DeployLens is a read-only CLI for troubleshooting deployments on Ubuntu. Run it on the server to see which Nginx routes point to reachable local ports, what TCP listeners are present, and which listener owners it can verify through PM2. The report shows the evidence behind each finding and suggests what to check next.

## Requirements

- **Ubuntu and Node.js.** The first release targets Ubuntu 22.04 LTS or newer with Node.js 22 or 24. The live lab was verified on Ubuntu 26.04.1 LTS with Node.js 22.24.0, npm 12.2.3, and Nginx 1.28.3. The local test suite also ran on macOS with Node.js 24.20.0.
- **Listener inventory.** Ubuntu's `ss` command comes from `iproute2`. Restricted visibility can hide listener PIDs.
- **Nginx and PM2.** These are optional collectors. The verified lab uses a simple Nginx reverse proxy and a same-user PM2 7.1.4 app in fork mode. Run as the Unix user that owns the PM2 app to see its process association when the listener PID is visible. PM2 verification uses `ps` from `procps`.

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

DeployLens automatically asks the system Nginx binary for its validated on-disk configuration with `nginx -T`. It uses the dumped files to follow includes, including files outside `/etc/nginx`. If the dump is unavailable, DeployLens falls back to reading `/etc/nginx`. To select a different directory for the file reader, pass `--nginx-config-dir /absolute/path` with the directory containing `nginx.conf`.

## Read the report

The default report puts the expected port first and shows a short line for each relevant check. Without a port or domain, it starts with a server overview. This example shows a reachable local port and incomplete Nginx coverage.

```text
DeployLens · Port 3000

✓ TCP        Port 3000 is reachable on IPv4 and IPv6 loopback
? Nginx      Couldn’t verify which route forwards to port 3000.
? PM2        Observed example-api. Ownership of port 3000 is unverified.

Next check  Check the Nginx proxy rule for your app’s hostname.

Scan checks  1 passed · 0 failed · 3 skipped · partial coverage
Details  --verbose   JSON  --json
```

Related skips can share one line. The footer counts individual scan checks. Use `--verbose` for diagnostic IDs, paths, process IDs, and probe evidence. Use `--json` for scripts. Set `NO_COLOR=1` to turn off terminal colors.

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

- Supported Nginx routes use an exact hostname and a simple root `location /` with a direct HTTP loopback target or a named upstream with one literal loopback member. An HTTP redirect and an HTTPS proxy for the same hostname can coexist on different listeners. Upstream pools with multiple members, variable targets, rewrites, and regex locations can leave coverage incomplete. A domain scan can verify a supported site even if a separate site uses unsupported routing. An unresolved include can still leave coverage incomplete. Nginx observations describe the files on disk. A running worker may still be using a previous configuration.
- TCP and opt-in HTTP probes use loopback, share a five-second budget, and run up to four at a time. A scan probes at most 32 distinct loopback endpoints, with the expected port first when supplied. Public URLs, DNS, TLS, firewall reachability, and container networking are outside the first release scope.
- Process associations use the current user's PM2 PID files and the actual socket owner. For apps launched through npm or a shell, DeployLens can verify a stable Linux process chain between the PM2 launcher and the listener. Verbose and JSON reports include the listener PID and chain. A limited socket inventory or a changing process chain can leave ownership unverified. Other process managers are outside the first release scope.

## Develop locally

```bash
npm ci
npm test
node dist/cli.js --help
```

`npm test` builds the CLI and runs the test suite. Live Linux listener and PM2 observations are available on Ubuntu. The suite also exercises local HTTP and TCP fixtures on macOS.

## License

[MIT](LICENSE)
