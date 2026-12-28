# Changelog

## Unreleased

- Recover Nginx proxy routes in the file reader when Certbot’s readable TLS options are the only external include blocking routing analysis.

## 0.2.0

- Simplify installation and usage examples in the README.
- Link TCP listeners to PM2-managed apps through a verified process chain, including apps launched through npm and a shell.
- Discover Nginx routes automatically from `nginx -T`, including external includes and separate HTTP and HTTPS server blocks for the same hostname.
- Resolve named upstreams with one literal loopback member and report Nginx coverage for the requested hostname.
- Use a compact terminal report by default and add `--verbose` for the detailed diagnostic report.

## 0.1.0

First release of the DeployLens CLI for Ubuntu.

- `deploylens scan` reports supported Nginx routes, local TCP listeners, and observable PM2 processes.
- `deploylens scan port <port>` checks the expected port and compares it with the configured upstream when route evidence allows it.
- `--domain` focuses the scan and `--health-path` adds an optional local HTTP check.
- Terminal reports show evidence and next steps. `--json` returns a versioned report with findings, topology, and collector coverage.
