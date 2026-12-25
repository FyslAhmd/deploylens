# DeployLens

## Release goal

DeployLens `0.1.0` will let developers run one command on an Ubuntu server to see which deployment checks passed, what failed, and what to check next. It will compare the Nginx routes it can read with TCP listeners, upstream reachability, and PM2 app processes it can verify. The report will include the evidence behind each finding and identify any checks it had to skip.

## Scan commands

```bash
deploylens scan
deploylens scan port 5000
deploylens scan --domain api.example.test --health-path /health --json
```

`scan` checks supported local services and routes. `scan port 5000` runs the same checks and adds IPv4 and IPv6 loopback probes for the expected port. `--domain` focuses the output on one exact Nginx hostname, and `--health-path` opts into a local HTTP check. Run as the user who owns the PM2 app to see its process and listener association. Scans leave service configuration as-is.

If your Nginx configuration is outside `/etc/nginx`, use `--nginx-config-dir /absolute/path` with the directory containing `nginx.conf`. DeployLens reads routes from that directory and reports the resulting on-disk configuration.

## Day 1 setup

- **Git workspace:** This directory is the project repository. The SSH remote is `git@github.com:FyslAhmd/deploylens.git`.
- **Development machine:** Verified Node.js `24.20.0`, npm `11.19.0`, and Git `2.55.0` on the Mac.
- **Ubuntu target:** Ubuntu 22.04 and newer. Verify Ubuntu 22.04 as the minimum version and Ubuntu 24.04 before release. Record the versions actually tested before publishing. The CLI runtime targets maintained Node.js 22 and 24 releases.
- **Lab plan:** Use the Ubuntu 26.04 VPS with Node 22 for the Week 2 lab. Set up Nginx and a small Node app managed by PM2, then run the scanner as the same normal user. Use `api.example.test` and a loopback-only app on port 5000 for examples.
- **npm account:** Set up during release week. The CLI can be built and installed from a local tarball during development.

## First release checks

| Lab case | What the report should say |
| --- | --- |
| Nginx points to port 5000 and the app is listening there | The configured upstream is reachable and the expected port is available. |
| Nginx points to an unused port while the app is listening on 5000 | The configured upstream refused the connection. A scan expecting 5000 also reports the mismatch when the route is clear. |
| Nginx points to port 5000 but the app has stopped | The upstream is unreachable even though the configured port matches the expected port. |
| The scanner cannot read a config or verify process ownership | The report explains the missing evidence and still shows the observations it could collect. |

## First release scope

- Nginx checks cover exact hostnames with a simple root `location /` and a literal HTTP proxy target on `127.0.0.1` or `::1` with an explicit port. Named upstream pools, variable targets, and routes that depend on rewrites or regex locations can leave route coverage incomplete. The scanner reads configuration on disk and cannot verify whether Nginx loaded the latest edit.
- TCP results describe local reachability. The optional HTTP health check requests a path directly on the reachable loopback endpoint. Public URLs, DNS, TLS, firewall reachability, and container networking are outside the first release scope.
- Process associations require evidence from the current user's supported PM2 PID layout and the Linux listener inventory. Restricted process visibility and other process managers can leave ownership unverified.

## Report behavior

The report uses `schemaVersion: 1` independently of the npm package version. JSON includes the scan input, collector coverage, normalized observations, findings, and counts by finding status. An expected-port probe can succeed even when an Nginx comparison is skipped due to incomplete route coverage.

The JSON `topology` groups routes by site and links each upstream to listener, PM2, and probe evidence when available. Wildcard binds are labeled separately from exact binds. TCP results are tied to their exact address and port, so results for IPv4 and IPv6 can differ. If several sites are candidates for an expected-port comparison, the report lists them and suggests `--domain`.

Collector coverage describes how much the scanner could inspect. An `ok` listener query can verify an empty list or return sockets whose process IDs are hidden. A `partial` listener query reports the rows it could read and explains the output it couldn't use. A `skipped` Nginx check can explain that it couldn't read the configuration. A TCP refusal is a separate observation that can support an upstream reachability finding.

A scan probes up to 32 distinct loopback endpoints, prioritizing the expected port when supplied. TCP and opt-in HTTP probes share a five-second budget and run up to four at a time. Coverage explains when the endpoint limit or the time budget leaves targets unchecked. Reports include selected observations such as hostnames, configuration file locations, and HTTP status codes. Review that metadata before sharing a report.

The diagnostic IDs distinguish the configured port comparison (`DEP001`), configured upstream reachability (`DEP003`), HTTP health response (`DEP006`), and expected-port reachability (`DEP007`). The expected-port check requires a complete listener inventory and refusals from all applicable loopback probes before it reports a missing listener. Coverage findings (`COV001`–`COV005`) explain what each collector could only partially check or had to skip.

The terminal groups a confirmed port mismatch and refused connection when they refer to the same on-disk route. The next step appears with the first actionable finding. JSON retains each diagnostic record and identifies the probe source as `local-loopback`.

| Finding status | Example |
| --- | --- |
| `pass` | A TCP connection to the configured upstream succeeded. |
| `warn` | The connection attempt timed out, leaving upstream reachability uncertain. |
| `fail` | The configured upstream refused a TCP connection. |
| `skip` | The upstream comparison needs an Nginx route that couldn't be read. |

The exit codes are `0` for usable evidence with no failed check, `1` for a failed check with usable evidence, and `2` for invalid usage or a scan with no usable evidence. A usable report can still have partial coverage.

## Run from a development build

Build from the project directory, then run one of the scan commands.

```bash
npm run build
node dist/cli.js scan
node dist/cli.js scan port 5000 --json
```

These commands scan the host where they run. On the Ubuntu lab, the report can show the on-disk route for `api.example.test`, the Node listener on port 5000, and the associated PM2 process. Other sites or include files can result in partial coverage. The test suite exercises synthetic healthy and wrong-port deployments.
