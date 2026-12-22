#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { parseCliArgs } from "./cli-args.js";
import { runScan } from "./scan.js";
import { exitCodes } from "./scan-report.js";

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
  --domain <hostname>     Focus on an exact Nginx hostname
  --health-path <path>    Choose a local health path such as /health
  --json                 Print JSON
  -h, --help             Show scan usage

The port form adds an expected application port from 1 through 65535.
This build displays sample data.`;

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
      console.log(version);
      break;
    }
    case "scan":
      runScan(command.options);
      break;
  }
} catch (error) {
  console.error(`DeployLens: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = exitCodes.invalidUsage;
}
