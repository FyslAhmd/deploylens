# DeployLens

DeployLens checks local ports, Nginx routes, and PM2 apps on your Ubuntu server. It shows what passed, what it couldn’t verify, and what to check next.

## Install and run

Open your existing project directory on the Ubuntu server you want to check. Install DeployLens with npm, then launch it with `npx`.

```bash
npm i deploylens
npx deploylens scan
```

The scan checks the server where you run it. Use the port form to check the port your app should be listening on. Replace `3000` with your app’s expected port.

```bash
npx deploylens scan port 3000
```

If the server hosts several sites, add `--domain` with your app’s Nginx hostname. Add `--health-path` if your app has an endpoint you want to check over local HTTP.

```bash
npx deploylens scan port 3000 --domain app.example.test
npx deploylens scan port 3000 --domain app.example.test --health-path /health
```

## Read the report

This example shows a local listener on port `3000`, a reachable Nginx upstream, and a verified link to the PM2 app through its child process.

```text
DeployLens · Port 3000 · app.example.test

✓ TCP        Port 3000 is reachable on IPv4 and IPv6 loopback
✓ Nginx      app.example.test — configured upstream is reachable (port 3000)
✓ PM2        example-api linked to port 3000 through a child process.

Scan checks  3 passed · 0 failed · complete coverage
Details  --verbose   JSON  --json
```

Add `--verbose` to see diagnostic IDs, configuration paths, PIDs, and probe evidence. Add `--json` to save a structured report. Set `NO_COLOR=1` to turn off terminal colors.

```bash
npx deploylens scan port 3000 --verbose
npx deploylens scan port 3000 --json > report.json
```

Related skips can share one line. The footer counts individual diagnostic checks.

## Requirements

- **Ubuntu and Node.js.** DeployLens targets Ubuntu 22.04 LTS or newer with Node.js 22 or 24. The live VPS was verified on Ubuntu 26.04.1 LTS with Node.js 22.24.0, npm 12.2.3, Nginx 1.28.3, and PM2 7.1.4.
- **TCP listeners.** DeployLens uses Ubuntu’s `ss` command from `iproute2`. Process visibility varies with permissions.
- **Nginx and PM2.** These checks use the services available on your server. Run the scan as the Unix user that owns the PM2 app when you want to verify process ownership. PM2 verification uses `ps` from `procps` and Linux process information.

## Troubleshooting

### Skipped checks

| Coverage ID | What to check |
| --- | --- |
| `COV001` Nginx routes | Review which config directory is being read, whether the files are readable, and whether the route uses a supported form. Partial route inventory can prevent a port comparison even if a visible route is reachable. |
| `COV002` TCP listeners | Check that `ss` is available and the current user can see the relevant socket evidence. PID visibility affects process associations. |
| `COV003` PM2 processes | Run the scan as the PM2 app's owner and check that it can read the app and daemon PID files. Other checks can still run. |
| `COV004` TCP probes | Check whether there are supported loopback targets. Focus the scan with `--domain` or prioritize an expected port if limits left targets unchecked. |
| `COV005` HTTP health probes | Check whether the app is reachable over TCP first. When time is exhausted, focus the scan on your app's domain or port. HTTP probes run only when you supply `--health-path`. |

If several routes are candidates for the expected port, supply `--domain` to narrow the scan. When Nginx's configuration matches the expected port and the connection is refused, check the application listener. A confirmed port mismatch and refusal for the same route appear together in the terminal report.

DeployLens automatically uses `nginx -T` to read the configuration files Nginx validates. If the dump is unavailable, it reads `/etc/nginx`. The fallback can account for Certbot’s standard TLS options include when the file is readable and contains only supported TLS directives. For a different configuration directory, pass `--nginx-config-dir /absolute/path` with the directory containing `nginx.conf`.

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
