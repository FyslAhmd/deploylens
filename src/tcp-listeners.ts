import { isIP } from "node:net";
import { runCommand, type CommandResult, type CommandRunner } from "./command-runner.js";
import type { CollectorResult, TcpEndpoint, TcpListener } from "./scan-model.js";

type ListenerResult = Extract<CollectorResult, { collector: "listeners" }>;

interface ListenerCollectorOptions {
  platform?: NodeJS.Platform;
  run?: CommandRunner;
}

const commandFailures: Record<Extract<CommandResult, { ok: false }>["reason"], string> = {
  "not-found": "The ss command is unavailable. It is provided by iproute2 on Ubuntu.",
  "permission-denied": "Permission denied while collecting TCP listeners with ss.",
  timeout: "The ss command timed out.",
  "output-limit": "The ss command exceeded the output limit.",
  failed: "The ss command failed.",
};

export async function collectTcpListeners({
  platform = process.platform,
  run = runCommand,
}: ListenerCollectorOptions = {}): Promise<ListenerResult> {
  if (platform !== "linux") {
    return { collector: "listeners", status: "skipped", reason: "TCP listener collection requires Linux.", facts: [] };
  }

  const result = await run("ss", ["-H", "-ltnp"]);
  if (!result.ok) {
    return { collector: "listeners", status: "skipped", reason: commandFailures[result.reason], facts: [] };
  }

  const { facts, unrecognizedRows } = parseSsOutput(result.stdout);
  const limitations: string[] = [];
  if (unrecognizedRows > 0) {
    limitations.push(`Unrecognized ss output in ${unrecognizedRows} listener row(s).`);
  }
  if (result.stderr.trim()) {
    limitations.push("The ss command reported a diagnostic while collecting TCP listeners.");
  }
  if (limitations.length === 0) {
    return { collector: "listeners", status: "ok", facts };
  }

  const reason = limitations.join(" ");
  return facts.length > 0
    ? { collector: "listeners", status: "partial", reason, facts }
    : { collector: "listeners", status: "skipped", reason, facts: [] };
}

function parseSsOutput(stdout: string): { facts: TcpListener[]; unrecognizedRows: number } {
  const facts: TcpListener[] = [];
  let unrecognizedRows = 0;

  for (const line of stdout.split("\n")) {
    const row = line.trim();
    if (!row) {
      continue;
    }

    const fields = /^LISTEN\s+\d+\s+\d+\s+(\S+)\s+\S+(?:\s+(.*))?$/u.exec(row);
    const endpoint = fields && parseEndpoint(fields[1]);
    if (!endpoint) {
      unrecognizedRows += 1;
      continue;
    }

    const pids = parsePids(fields[2]);
    if (pids.length === 0) {
      facts.push({ endpoint });
    } else {
      for (const pid of pids) {
        facts.push({ endpoint, pid });
      }
    }
  }

  return { facts, unrecognizedRows };
}

function parseEndpoint(value: string): TcpEndpoint | undefined {
  const separator = value.lastIndexOf(":");
  if (separator < 1) {
    return undefined;
  }

  const portText = value.slice(separator + 1);
  const port = Number(portText);
  if (!/^\d+$/u.test(portText) || port < 1 || port > 65535) {
    return undefined;
  }

  let address = value.slice(0, separator);
  if (address.startsWith("[") && address.endsWith("]")) {
    address = address.slice(1, -1);
  }
  // Keep an interface scope such as "%lo" in the reported bind address.
  const [ip, scope, extra] = address.split("%");
  if (address !== "*" && (
    isIP(ip) === 0 || extra !== undefined || (scope !== undefined && !/^[\w.@-]+$/u.test(scope))
  )) {
    return undefined;
  }

  return { address, port };
}

function parsePids(details: string | undefined): number[] {
  const prefix = "users:(";
  if (!details?.startsWith(prefix) || !details.endsWith(")")) {
    return [];
  }

  const owners = details.slice(prefix.length, -1);
  const pids = new Set<number>();
  let parsedLength = 0;

  // Parse whole entries so a PID-looking string inside a process name is just a name.
  for (const match of owners.matchAll(/\("(?:[^"\\]|\\.)*",pid=(\d+),fd=\d+\)(?:,|$)/gyu)) {
    parsedLength += match[0].length;
    const pid = Number(match[1]);
    if (Number.isSafeInteger(pid) && pid > 0) {
      pids.add(pid);
    }
  }

  return parsedLength === owners.length ? [...pids] : [];
}
