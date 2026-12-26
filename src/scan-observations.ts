import { endpointKey, loopbackTargets, matchListener } from "./endpoint-identity.js";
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
    targets.push(...loopbackTargets(input.expectedPort));
  }

  const scopedListeners = listeners.filter(({ endpoint }) =>
    endpoint.port === input.expectedPort || targets.some((target) => matchListener(endpoint, target)),
  );
  const scopedBinds = new Set(scopedListeners.map(({ endpoint, pid }) => `${endpointKey(endpoint)}\0${pid}`));
  const scopedPm2 = pm2.flatMap((app) => {
    if (app.state !== "observed") return [];
    const appListeners = app.listeners.filter((endpoint) => scopedBinds.has(`${endpointKey(endpoint)}\0${app.pid}`));
    const listenerLineage = app.listenerLineage?.filter(({ endpoint, listenerPid }) =>
      scopedBinds.has(`${endpointKey(endpoint)}\0${listenerPid}`));
    if (!appListeners.length && !listenerLineage?.length) return [];
    const { listenerLineage: _original, ...observed } = app;
    return [{ ...observed, listeners: appListeners, ...(listenerLineage?.length && { listenerLineage }) }];
  });
  const targetKeys = new Set(targets.map(endpointKey));
  const inScope = ({ target }: { target: TcpEndpoint }) => targetKeys.has(endpointKey(target));
  return {
    routes: scopedRoutes,
    listeners: scopedListeners,
    pm2: scopedPm2,
    tcp: tcp.filter(inScope),
    http: http.filter(inScope),
  };
}
