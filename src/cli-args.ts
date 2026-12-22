import { isIP } from "node:net";
import { parseArgs } from "node:util";
import type { ScanInput } from "./scan-model.js";

export interface ScanOptions extends ScanInput {
  json: boolean;
}

type CliCommand =
  | { kind: "help"; scope: "general" | "scan" }
  | { kind: "version" }
  | { kind: "scan"; options: ScanOptions };

export function parseCliArgs(args: string[]): CliCommand {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      domain: { type: "string" },
      "health-path": { type: "string" },
      json: { type: "boolean" },
    },
  });

  const [command, subject, port] = positionals;

  if (command === undefined) {
    if (values.domain !== undefined || values["health-path"] !== undefined || values.json) {
      throw new Error("Use scan before --domain, --health-path, or --json.");
    }
    return values.version ? { kind: "version" } : { kind: "help", scope: "general" };
  }

  if (command !== "scan") {
    throw new Error(`Unknown command ${JSON.stringify(command)}. Run deploylens --help.`);
  }

  if (positionals.length > 1 && (subject !== "port" || positionals.length !== 3)) {
    throw new Error("Use deploylens scan or deploylens scan port <port>.");
  }

  const options: ScanOptions = { json: values.json ?? false };

  if (port !== undefined) {
    options.expectedPort = parsePort(port);
  }
  if (values.domain !== undefined) {
    options.domain = parseDomain(values.domain);
  }
  if (values["health-path"] !== undefined) {
    options.healthPath = parseHealthPath(values["health-path"]);
  }

  if (values.help) {
    return { kind: "help", scope: "scan" };
  }
  if (values.version) {
    return { kind: "version" };
  }
  return { kind: "scan", options };
}

function parsePort(value: string): number {
  const port = Number(value);
  if (value.length === 0 || /\D/u.test(value) || port < 1 || port > 65535) {
    throw new Error("Expected a decimal port number from 1 through 65535.");
  }
  return port;
}

function parseDomain(value: string): string {
  const hostname = value.replace(/\.$/u, "").toLowerCase();
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

  if (hostname.length > 253 || isIP(hostname) || !hostname.split(".").every((part) => label.test(part))) {
    throw new Error("--domain requires an exact hostname such as api.example.test.");
  }
  return hostname;
}

function parseHealthPath(value: string): string {
  if (!value.startsWith("/") || value.startsWith("//") || /[?#\\\s\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error("--health-path requires a local path such as /health, without a query or fragment.");
  }
  return value;
}
