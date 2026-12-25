import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { isLocalHealthPath } from "./health-path.js";
import { normalizeHostname } from "./hostname.js";
import type { ScanInput } from "./scan-model.js";

export interface ScanOptions extends ScanInput {
  json: boolean;
  verbose?: boolean;
}

type CliCommand =
  | { kind: "help"; scope: "general" | "scan" }
  | { kind: "version" }
  | { kind: "scan"; options: ScanOptions };

export class CliUsageError extends Error {}

export function parseCliArgs(args: string[]): CliCommand {
  const { positionals, values } = parseFlags(args);
  const [command, subject, port] = positionals;

  if (command === undefined) {
    if (values.domain !== undefined || values["health-path"] !== undefined
      || values["nginx-config-dir"] !== undefined || values.json || values.verbose) {
      throw new CliUsageError("Use scan before scan options such as --domain or --json.");
    }
    return values.version ? { kind: "version" } : { kind: "help", scope: "general" };
  }

  if (command !== "scan") {
    throw new CliUsageError("Unknown command. Run deploylens --help.");
  }

  if (positionals.length > 1 && (subject !== "port" || positionals.length !== 3)) {
    throw new CliUsageError("Use deploylens scan or deploylens scan port <port>.");
  }

  const options: ScanOptions = { json: values.json ?? false };
  if (values.verbose) options.verbose = true;

  if (port !== undefined) {
    options.expectedPort = parsePort(port);
  }
  if (values.domain !== undefined) {
    options.domain = parseDomain(values.domain);
  }
  if (values["health-path"] !== undefined) {
    options.healthPath = parseHealthPath(values["health-path"]);
  }
  if (values["nginx-config-dir"] !== undefined) {
    const configDir = values["nginx-config-dir"];
    if (!isAbsolute(configDir) || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(configDir)) {
      throw new CliUsageError("--nginx-config-dir requires an absolute local directory path.");
    }
    options.nginxConfigDir = configDir;
  }

  if (values.help) {
    return { kind: "help", scope: "scan" };
  }
  if (values.version) {
    return { kind: "version" };
  }
  return { kind: "scan", options };
}

function parseFlags(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        domain: { type: "string" },
        "health-path": { type: "string" },
        "nginx-config-dir": { type: "string" },
        json: { type: "boolean" },
        verbose: { type: "boolean" },
      },
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      throw new CliUsageError("Unknown option. Run deploylens scan --help.");
    }
    if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      throw new CliUsageError("An option is missing a value or has an invalid value. Run deploylens scan --help.");
    }
    throw error;
  }
}

function parsePort(value: string): number {
  const port = Number(value);
  if (value.length === 0 || /\D/u.test(value) || port < 1 || port > 65535) {
    throw new CliUsageError("Expected a decimal port number from 1 through 65535.");
  }
  return port;
}

function parseDomain(value: string): string {
  const hostname = normalizeHostname(value);
  if (hostname === undefined) {
    throw new CliUsageError("--domain requires an exact hostname such as api.example.test.");
  }
  return hostname;
}

function parseHealthPath(value: string): string {
  if (!isLocalHealthPath(value)) {
    throw new CliUsageError("--health-path requires a local path such as /health, without a query or fragment.");
  }
  return value;
}
