#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { CliUsageError, parseCliArgs } from "./cli-args.js";
import { formatCompactReport } from "./compact-report.js";
import { collectLiveFacts } from "./live-collectors.js";
import { runScan } from "./scan.js";
import { exitCodes, getScanExitCode } from "./scan-report.js";
import { cleanOutputText, formatJsonReport } from "./report-output.js";
import { formatTerminalReport } from "./terminal-report.js";

const generalHelp = `DeployLens — local deployment diagnostics

Usage:
  deploylens scan [options]
  deploylens scan port <port> [options]

Options:
  -h, --help      Show usage
  -v, --version   Show package version

Run deploylens scan --help for scan options.`;

const scanHelp = `Usage:
  deploylens scan [options]
  deploylens scan port <port> [options]

Options:
  --domain <hostname>      Focus on an exact Nginx hostname
  --health-path <path>     Choose a local health path such as /health
  --nginx-config-dir <dir>  Read nginx.conf from an alternate absolute directory
  --json                   Print JSON
  --verbose                Show diagnostic IDs, evidence, and listener details
  -h, --help               Show scan usage

The port form checks an expected application port from 1 through 65535.
Run on your Ubuntu VPS to inspect the local deployment.`;

try {
  const command = parseCliArgs(process.argv.slice(2));

  switch (command.kind) {
    case "help":
      console.log(command.scope === "scan" ? scanHelp : generalHelp);
      break;
    case "version": {
      const manifest = new URL("../package.json", import.meta.url);
      const { version }: { version?: unknown } = JSON.parse(readFileSync(manifest, "utf8"));
      if (typeof version !== "string") {
        throw new Error("The package version is missing from package.json.");
      }
      console.log(cleanOutputText(version));
      break;
    }
    case "scan": {
      const { json, verbose, ...input } = command.options;
      const facts = await collectLiveFacts(input);
      const report = runScan(input, () => facts);
      const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== "dumb";
      const output = json ? formatJsonReport(report)
        : verbose ? `DeployLens live scan\n\n${formatTerminalReport(report)}` : formatCompactReport(report, color);
      console.log(output);
      process.exitCode = getScanExitCode(report);
      break;
    }
  }
} catch (error) {
  const message = error instanceof CliUsageError ? error.message : "Could not complete the command.";
  console.error(`DeployLens: ${message}`);
  process.exitCode = exitCodes.invalidUsage;
}
