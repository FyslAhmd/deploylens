import type {
  CollectorResult,
  Finding,
  NginxRoute,
  ScanInput,
  ScanReport,
  TcpEndpoint,
  TcpListener,
  TcpProbeResult,
} from "./scan-model.js";
import { createScanReport } from "./scan-report.js";

type CollectFacts = (input: ScanInput) => readonly CollectorResult[];

export function runScan(input: ScanInput, collectFacts: CollectFacts): ScanReport {
  const collectors = collectFacts(input);
  const nginx = collectors.find((result) => result.collector === "nginx");
  const routes = (nginx?.facts ?? []).filter((route) => !input.domain || route.domain === input.domain);
  const probes = collectors.find((result) => result.collector === "tcp")?.facts ?? [];
  const listeners = collectors.find((result) => result.collector === "listeners")?.facts ?? [];

  const findings = routes.map((route) => checkUpstream(route, probes));
  if (routes.length === 0) {
    findings.push({
      id: "DEP003",
      status: "skip",
      title: "No supported Nginx route was found in scope",
      evidence: [nginx && nginx.status !== "ok" ? nginx.reason : "No matching route was observed."],
    });
  }
  if (input.expectedPort !== undefined) {
    findings.push(checkExpectedPort(input.expectedPort, routes, nginx?.status === "ok", listeners));
  }
  return createScanReport(input, collectors, findings);
}

function checkUpstream(route: NginxRoute, probes: readonly TcpProbeResult[]): Finding {
  const target = formatEndpoint(route.upstream);
  const probe = probes.find(({ target }) =>
    target.address === route.upstream.address && target.port === route.upstream.port,
  );
  const evidence = [describeRoute(route)];

  switch (probe?.outcome) {
    case "reachable":
      return {
        id: "DEP003",
        status: "pass",
        title: `${route.domain} — configured upstream is reachable`,
        evidence: [...evidence, `A TCP connection to ${target} succeeded.`],
      };
    case "refused":
      return {
        id: "DEP003",
        status: "fail",
        title: `${route.domain} — configured upstream refused the connection`,
        evidence: [...evidence, `The TCP connection to ${target} was refused.`],
        nextStep: "Verify that the intended application is listening at the configured address and port.",
      };
    case "timeout":
      return {
        id: "DEP003",
        status: "warn",
        title: `${route.domain} — upstream reachability is uncertain`,
        evidence: [...evidence, `The TCP connection to ${target} timed out.`],
        nextStep: "Retry the probe and check whether the upstream is accepting connections.",
      };
    default:
      return {
        id: "DEP003",
        status: "skip",
        title: `${route.domain} — upstream reachability could not be checked`,
        evidence: [...evidence, `No usable TCP probe result was available for ${target}.`],
      };
  }
}

function checkExpectedPort(
  expectedPort: number,
  routes: readonly NginxRoute[],
  completeNginxCoverage: boolean,
  listeners: readonly TcpListener[],
): Finding {
  const [route] = routes;
  if (!route || routes.length !== 1 || !completeNginxCoverage) {
    return {
      id: "DEP001",
      status: "skip",
      title: "The expected port could not be compared to a single configured route",
      evidence: [
        `Expected application port: ${expectedPort}.`,
        `Matching Nginx routes observed: ${routes.length}.`,
        ...(!completeNginxCoverage ? ["Nginx route coverage is incomplete."] : []),
      ],
      ...(routes.length > 1 ? { nextStep: "Use --domain to focus the scan on an exact hostname." } : {}),
    };
  }

  const evidence = [describeRoute(route), `Expected application port: ${expectedPort}.`];
  const listener = listeners.find(({ endpoint }) =>
    endpoint.address === route.upstream.address && endpoint.port === expectedPort,
  );
  if (listener) {
    evidence.push(`A TCP listener was observed at ${formatEndpoint(listener.endpoint)}.`);
  }

  if (route.upstream.port === expectedPort) {
    return {
      id: "DEP001",
      status: "pass",
      title: `${route.domain} — configured port matches the expected port`,
      evidence,
    };
  }
  return {
    id: "DEP001",
    status: "fail",
    title: `${route.domain} — configured port differs from the expected port`,
    evidence,
    nextStep: `Verify whether this Nginx route should target port ${expectedPort}.`,
  };
}

function describeRoute({ source, location, upstream }: NginxRoute): string {
  return `Nginx configuration on disk (${source.file}:${source.line}) points ${location} to ${formatEndpoint(upstream)}.`;
}

function formatEndpoint({ address, port }: TcpEndpoint): string {
  return address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`;
}
