import { performance } from "node:perf_hooks";
import { endpointKey, loopbackTargets } from "./endpoint-identity.js";
import { isLocalHealthPath } from "./health-path.js";
import { isLoopbackEndpoint, probeHttp, probeTcp } from "./local-probes.js";
import type { CollectorResult, NginxRoute, ScanInput, TcpEndpoint } from "./scan-model.js";

type ProbeCollection = Extract<CollectorResult, { collector: "tcp" | "http" }>;
const maxProbeTargets = 32;

interface ProbeOptions {
  budgetMs?: number;
  tcpTimeoutMs?: number;
  httpTimeoutMs?: number;
  concurrency?: number;
}

export async function collectNetworkProbes(
  input: ScanInput,
  routes: readonly NginxRoute[],
  { budgetMs = 5000, tcpTimeoutMs = 1000, httpTimeoutMs = 1500, concurrency = 4 }: ProbeOptions = {},
): Promise<ProbeCollection[]> {
  const deadline = performance.now() + budgetMs;
  const targets = selectTargets(input, routes);
  const selected = targets.slice(0, maxProbeTargets);
  const omitted = targets.length - selected.length;
  const tcp = await runBatch(selected, deadline, tcpTimeoutMs, concurrency, probeTcp);
  const results: ProbeCollection[] = [];

  if (!targets.length) {
    results.push({ collector: "tcp", status: "skipped", reason: "No supported loopback TCP targets were selected.", facts: [] });
  } else if (omitted === 0 && tcp.skipped === 0) {
    results.push({ collector: "tcp", status: "ok", facts: tcp.facts });
  } else {
    const limitations: string[] = [];
    if (omitted > 0) limitations.push(`The probe target limit left ${omitted} TCP target(s) unchecked.`);
    if (tcp.skipped > 0) limitations.push(`The probe budget left ${tcp.skipped} TCP target(s) unchecked.`);
    const reason = limitations.join(" ");
    results.push(tcp.facts.length
      ? { collector: "tcp", status: "partial", reason, facts: tcp.facts }
      : { collector: "tcp", status: "skipped", reason, facts: [] });
  }

  const { healthPath } = input;
  if (healthPath === undefined) return results;
  if (!isLocalHealthPath(healthPath)) {
    results.push({ collector: "http", status: "skipped", reason: "The requested health path is invalid.", facts: [] });
    return results;
  }

  const reachable = tcp.facts.filter(({ outcome }) => outcome === "reachable").map(({ target }) => target);
  if (!reachable.length) {
    results.push({
      collector: "http", status: "skipped",
      reason: "No selected target was confirmed reachable over TCP.", facts: [],
    });
    return results;
  }

  const http = await runBatch(reachable, deadline, httpTimeoutMs, concurrency,
    (target, timeoutMs) => probeHttp(target, healthPath, timeoutMs)).catch(() => undefined);
  if (!http) {
    results.push({ collector: "http", status: "skipped", reason: "HTTP probe collection failed.", facts: [] });
  } else if (http.skipped === 0) {
    results.push({ collector: "http", status: "ok", facts: http.facts });
  } else {
    const reason = `The probe budget left ${http.skipped} HTTP target(s) unchecked.`;
    results.push(http.facts.length
      ? { collector: "http", status: "partial", reason, facts: http.facts }
      : { collector: "http", status: "skipped", reason, facts: [] });
  }
  return results;
}

function selectTargets(input: ScanInput, routes: readonly NginxRoute[]): TcpEndpoint[] {
  const targets = new Map<string, TcpEndpoint>();
  function add(target: TcpEndpoint) {
    if (isLoopbackEndpoint(target)) {
      targets.set(endpointKey(target), { address: target.address, port: target.port });
    }
  }

  // Prioritize the explicitly requested port within the shared probe budget.
  if (input.expectedPort !== undefined) {
    for (const target of loopbackTargets(input.expectedPort)) add(target);
  }
  for (const route of routes) {
    if (input.domain === undefined || route.domain === input.domain) add(route.upstream);
  }
  return [...targets.values()];
}

async function runBatch<Result extends { outcome: string }>(
  targets: readonly TcpEndpoint[],
  deadline: number,
  timeoutMs: number,
  concurrency: number,
  probe: (target: TcpEndpoint, timeoutMs: number) => Promise<Result>,
): Promise<{ facts: Result[]; skipped: number }> {
  const outcomes: (Result | undefined)[] = [];
  let next = 0;
  const workers = Math.min(targets.length, Math.max(1, Math.floor(concurrency)));

  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < targets.length) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) return;

      const index = next++;
      const result = await probe(targets[index], Math.min(timeoutMs, remaining));
      if (remaining < timeoutMs && result.outcome === "timeout") return;
      outcomes[index] = result;
    }
  }));

  const facts = outcomes.filter((result) => result !== undefined);
  return { facts, skipped: targets.length - facts.length };
}
