# Changelog

## Unreleased

- Use a compact terminal report by default and add `--verbose` for the detailed diagnostic report.

## 0.1.0

First release of the DeployLens CLI for Ubuntu.

- `deploylens scan` reports supported Nginx routes, local TCP listeners, and observable PM2 processes.
- `deploylens scan port <port>` checks the expected port and compares it with the configured upstream when route evidence allows it.
- `--domain` focuses the scan and `--health-path` adds an optional local HTTP check.
- Terminal reports show evidence and next steps. `--json` returns a versioned report with findings, topology, and collector coverage.
