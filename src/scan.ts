import type {
  CollectorResult,
  EndpointEvidence,
  ExpectedPortScope,
  Finding,
  HttpProbeResult,
  NginxRoute,
  ScanInput,
  ScanReport,
  TcpProbeResult,
} from "./scan-model.js";
import { checkCoverage } from "./coverage-findings.js";
import { buildDeploymentTopology } from "./deployment-topology.js";
import { formatEndpoint } from "./endpoint-format.js";
import { endpointKey } from "./endpoint-identity.js";
import { checkExpectedListener } from "./expected-listener.js";
import { createScanReport } from "./scan-report.js";
import { getScanObservations } from "./scan-observations.js";

type CollectFacts = (input: ScanInput) => readonly CollectorResult[];

export function runScan(input: ScanInput, collectFacts: CollectFacts): ScanReport {
  const collectors = collectFacts(input);
  const nginx = collectors.find((result) => result.collector === "nginx");
  const observations = getScanObservations(input, collectors);
  const topology = buildDeploymentTopology(input, observations, nginx?.status === "ok");
  const endpoints = new Map(topology.endpoints.map((evidence) => [endpointKey(evidence.target), evidence]));

  const findings = topology.sites.flatMap(({ routes }) =>
    routes.map((route) => checkUpstream(route, endpoints.get(endpointKey(route.upstream))?.tcp)),
  );
  if (topology.sites.length === 0) {
    findings.push({
      id: "DEP003",
      status: "skip",
      title: "No supported Nginx route was found in scope",
      evidence: [nginx && nginx.status !== "ok" ? nginx.reason : "No matching route was observed."],
    });
  }
  if (topology.expectedPort) {
    findings.push(checkExpectedPort(topology.expectedPort, endpoints, input.domain));
    const inventory = collectors.find((result) => result.collector === "listeners");
    findings.push(checkExpectedListener(topology.expectedPort.port, endpoints, inventory));
  }
  for (const result of observations.http) {
    if (result.path === input.healthPath) findings.push(checkHttpHealth(result));
  }
  findings.push(...checkCoverage(collectors));
  return createScanReport(input, collectors, findings, observations, topology);
}

function checkHttpHealth(result: HttpProbeResult): Finding {
  const endpoint = formatEndpoint(result.target);
  const request = `GET http://${endpoint}${result.path}`;
  if (result.outcome !== "response") {
    const status = result.outcome === "unknown" ? "skip" : "warn";
    const title = result.outcome === "timeout"
      ? "HTTP health request timed out"
      : "HTTP health response could not be verified";
    return {
      id: "DEP006", status, title,
      evidence: [`${request} did not produce an HTTP response.`],
    };
  }

  const code = result.statusCode;
  const evidence = [`${request} returned HTTP ${code}.`];
  if (code === 401 || code === 403) {
    return {
      id: "DEP006", status: "warn", title: "HTTP health endpoint requires access",
      evidence: [...evidence, "Application health is unverified."],
    };
  }
  if (code >= 500 && code < 600) {
    return {
      id: "DEP006", status: "fail", title: "HTTP health endpoint returned a server error", evidence,
      nextStep: "Check the application's logs for the health request.",
    };
  }
  if (code >= 200 && code < 300) {
    return { id: "DEP006", status: "pass", title: "HTTP health endpoint returned success", evidence };
  }
  if ([300, 301, 302, 303, 307, 308].includes(code)) {
    return { id: "DEP006", status: "warn", title: "HTTP health endpoint returned a redirect", evidence };
  }
  return { id: "DEP006", status: "warn", title: "HTTP health endpoint returned an unexpected status", evidence };
}

function checkUpstream(route: NginxRoute, probe: TcpProbeResult | undefined): Finding {
  const target = formatEndpoint(route.upstream);
  const evidence = [describeRoute(route)];

  switch (probe?.outcome) {
    case "reachable":
      return {
        id: "DEP003",
        status: "pass",
        route,
        title: `${route.domain} — configured upstream is reachable`,
        evidence: [...evidence, `A TCP connection to ${target} succeeded.`],
      };
    case "refused":
      return {
        id: "DEP003",
        status: "fail",
        route,
        title: `${route.domain} — configured upstream refused the connection`,
        evidence: [...evidence, `The TCP connection to ${target} was refused.`],
        nextStep: `Check whether the intended service for ${route.domain} is listening at ${target}.`,
      };
    case "timeout":
      return {
        id: "DEP003",
        status: "warn",
        route,
        title: `${route.domain} — upstream reachability is uncertain`,
        evidence: [...evidence, `The TCP connection to ${target} timed out.`],
        nextStep: `Retry a local TCP connection to ${target} and check whether the upstream is accepting connections.`,
      };
    default:
      return {
        id: "DEP003",
        status: "skip",
        route,
        title: `${route.domain} — upstream reachability could not be checked`,
        evidence: [...evidence, probe?.outcome === "unknown" && probe.reason === "address-family-unavailable"
          ? `The address family for ${target} is unavailable.`
          : `No usable TCP probe result was available for ${target}.`],
      };
  }
}

function checkExpectedPort(
  { port: expectedPort, comparison, candidateDomains }: ExpectedPortScope,
  endpoints: ReadonlyMap<string, EndpointEvidence>,
  domain: string | undefined,
): Finding {
  if (comparison.status === "skipped") {
    const reasons = {
      "no-route": "No supported route was found in scope.",
      "ambiguous-routes": "Multiple supported routes were found in scope.",
      "incomplete-routing-coverage": "Nginx route coverage is incomplete.",
    };
    const evidence = [`Expected application port: ${expectedPort}.`, reasons[comparison.reason]];
    if (candidateDomains.length) evidence.push(`Candidate domains: ${candidateDomains.join(", ")}.`);
    return {
      id: "DEP001",
      status: "skip",
      title: "The expected port could not be compared to a single configured route",
      evidence,
      ...(domain === undefined && candidateDomains.length > 1
        ? { nextStep: "Use --domain to focus the scan on one of the candidate hostnames." }
        : {}),
    };
  }

  const { route } = comparison;
  const evidence = [describeRoute(route), `Expected application port: ${expectedPort}.`];
  const expectedTarget = { address: route.upstream.address, port: expectedPort };
  const key = endpointKey(expectedTarget);
  const listener = endpoints.get(key)?.listeners.find(({ match }) => match === "exact")?.bind;
  if (listener) {
    evidence.push(`A TCP listener was observed at ${formatEndpoint(listener.endpoint)}.`);
  }

  if (route.upstream.port === expectedPort) {
    return {
      id: "DEP001",
      status: "pass",
      route,
      title: `${route.domain} — configured port matches the expected port`,
      evidence,
    };
  }
  if (endpoints.get(key)?.tcp?.outcome === "reachable") {
    if (endpoints.get(endpointKey(route.upstream))?.tcp?.outcome === "reachable") {
      evidence.push("TCP connections succeeded on both the configured and expected ports.");
    } else {
      evidence.push(`A TCP connection to the expected endpoint ${formatEndpoint(expectedTarget)} succeeded.`);
    }
  }
  return {
    id: "DEP001",
    status: "fail",
    route,
    title: `${route.domain} — configured port differs from the expected port`,
    evidence,
    nextStep: `Verify whether the on-disk Nginx route for ${route.domain} should target ${formatEndpoint(expectedTarget)}.`,
  };
}

function describeRoute({ source, location, upstream }: NginxRoute): string {
  return `Nginx configuration on disk (${source.file}:${source.line}) points ${location} to ${formatEndpoint(upstream)}.`;
}
