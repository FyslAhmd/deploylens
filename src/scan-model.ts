export interface ScanInput {
  expectedPort?: number;
  domain?: string;
  healthPath?: string;
  nginxConfigDir?: string;
}

export interface TcpEndpoint {
  address: string;
  port: number;
}

export const nginxProxyGroup = Symbol("nginxProxyGroup");

export interface NginxRoute {
  [nginxProxyGroup]?: object;
  domain: string;
  location: string;
  upstream: TcpEndpoint;
  source: {
    kind: "on-disk-config";
    file: string;
    line: number;
  };
}

export interface TcpListener {
  endpoint: TcpEndpoint;
  pid?: number;
}

export interface Pm2ListenerLineage {
  endpoint: TcpEndpoint;
  listenerPid: number;
  processChain: readonly number[];
}

export type Pm2ProcessObservation =
  | { name: string; state: "observed"; pid: number; listeners: readonly TcpEndpoint[]; listenerLineage?: readonly Pm2ListenerLineage[] }
  | { name: string; state: "unverified"; reason: string };

export type TcpProbeOutcome =
  | { outcome: "reachable" | "refused" | "timeout" }
  | { outcome: "unknown"; reason?: "address-family-unavailable" };

export type TcpProbeResult = {
  target: TcpEndpoint;
  elapsedMs?: number;
} & TcpProbeOutcome;

export type HttpProbeResult = {
  target: TcpEndpoint;
  path: string;
  elapsedMs?: number;
} & (
  | { outcome: "response"; statusCode: number }
  | { outcome: "timeout" | "connection-error" | "unknown"; statusCode?: never }
);

interface CollectorFacts {
  nginx: NginxRoute;
  listeners: TcpListener;
  pm2: Pm2ProcessObservation;
  tcp: TcpProbeResult;
  http: HttpProbeResult;
}

type CollectorName = keyof CollectorFacts;

export type CollectorCoverage = { collector: CollectorName } & (
  | { status: "ok" }
  | { status: "partial" | "skipped"; reason: string }
);

// Facts and reasons contain selected observations suitable for use in a report.
export type CollectorResult = {
  [Name in CollectorName]: { collector: Name } & (
    | { status: "ok"; facts: readonly CollectorFacts[Name][] }
    | { status: "partial"; facts: readonly CollectorFacts[Name][]; reason: string }
    | { status: "skipped"; facts: readonly []; reason: string }
  );
}[CollectorName];

export type FindingStatus = "pass" | "warn" | "fail" | "skip";

export interface Finding {
  id: string;
  status: FindingStatus;
  title: string;
  evidence: readonly string[];
  nextStep?: string;
  route?: NginxRoute;
}

export interface ScanObservations {
  routes: readonly NginxRoute[];
  listeners: readonly TcpListener[];
  pm2: readonly Pm2ProcessObservation[];
  tcp: readonly TcpProbeResult[];
  http: readonly HttpProbeResult[];
}

export type ListenerMatch = "exact" | "address-family-wildcard" | "unspecified-family-wildcard";

export interface EndpointEvidence {
  target: TcpEndpoint;
  listeners: readonly {
    bind: TcpListener;
    match: ListenerMatch;
    process?: { name: string; pid: number; listenerPid?: number; processChain?: readonly number[] };
  }[];
  tcp?: TcpProbeResult;
  http: readonly HttpProbeResult[];
}

export interface ExpectedPortScope {
  port: number;
  candidateDomains: readonly string[];
  comparison:
    | { status: "selected"; route: NginxRoute }
    | { status: "skipped"; reason: "no-route" | "ambiguous-routes" | "incomplete-routing-coverage" };
}

export interface DeploymentTopology {
  sites: readonly { domain: string; routes: readonly NginxRoute[] }[];
  endpoints: readonly EndpointEvidence[];
  expectedPort?: ExpectedPortScope;
}

export interface ScanReport {
  schemaVersion: 1;
  probeSource: "local-loopback";
  input: ScanInput;
  coverage: readonly CollectorCoverage[];
  observations: ScanObservations;
  topology: DeploymentTopology;
  findings: readonly Finding[];
  summary: {
    coverage: "complete" | "partial" | "unavailable";
    counts: Record<FindingStatus, number>;
  };
}
