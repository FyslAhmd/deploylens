import type { CollectorResult, ScanInput, ScanObservations, TcpEndpoint } from "./scan-model.js";

export function getScanObservations(input: ScanInput, collectors: readonly CollectorResult[]): ScanObservations {
  const routes = collectors.find((result) => result.collector === "nginx")?.facts ?? [];
  const listeners = collectors.find((result) => result.collector === "listeners")?.facts ?? [];
  const pm2 = collectors.find((result) => result.collector === "pm2")?.facts ?? [];
  const tcp = collectors.find((result) => result.collector === "tcp")?.facts ?? [];
  const http = collectors.find((result) => result.collector === "http")?.facts ?? [];
  if (input.domain === undefined) return { routes, listeners, pm2, tcp, http };

  const scopedRoutes = routes.filter((route) => route.domain === input.domain);
  const targets = scopedRoutes.map((route) => route.upstream);
  if (input.expectedPort !== undefined) {
    targets.push({ address: "127.0.0.1", port: input.expectedPort }, { address: "::1", port: input.expectedPort });
  }

  const scopedListeners = listeners.filter(({ endpoint }) => targets.some((target) => bindCoversTarget(endpoint, target)));
  const scopedPids = new Set(scopedListeners.map(({ pid }) => pid));
  const scopedPm2 = pm2.flatMap((app) => {
    if (app.state !== "observed") return [];
    const appListeners = app.listeners.filter((endpoint) => targets.some((target) => bindCoversTarget(endpoint, target)));
    return appListeners.length || scopedPids.has(app.pid) ? [{ ...app, listeners: appListeners }] : [];
  });
  const inScope = ({ target }: { target: TcpEndpoint }) => targets.some((endpoint) =>
    endpoint.address === target.address && endpoint.port === target.port,
  );
  return {
    routes: scopedRoutes,
    listeners: scopedListeners,
    pm2: scopedPm2,
    tcp: tcp.filter(inScope),
    http: http.filter(inScope),
  };
}

function bindCoversTarget(bind: TcpEndpoint, target: TcpEndpoint): boolean {
  return bind.port === target.port && (
    bind.address === target.address || bind.address === "*"
    || (bind.address === "0.0.0.0" && target.address === "127.0.0.1")
    || (bind.address === "::" && target.address === "::1")
  );
}
