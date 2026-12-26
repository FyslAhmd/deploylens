import { endpointKey, loopbackTargets, matchListener } from "./endpoint-identity.js";
import { nginxProxyGroup } from "./scan-model.js";
import type {
  DeploymentTopology,
  EndpointEvidence,
  ExpectedPortScope,
  NginxRoute,
  ScanInput,
  ScanObservations,
  TcpEndpoint,
  TcpListener,
} from "./scan-model.js";

export function buildDeploymentTopology(
  input: ScanInput,
  observations: ScanObservations,
  completeRoutingCoverage: boolean,
): DeploymentTopology {
  const routesByDomain = new Map<string, NginxRoute[]>();
  const targets = new Map<string, TcpEndpoint>();
  for (const route of observations.routes) {
    const routes = routesByDomain.get(route.domain) ?? [];
    routes.push(route);
    routesByDomain.set(route.domain, routes);
    targets.set(endpointKey(route.upstream), route.upstream);
  }
  if (input.expectedPort !== undefined) {
    for (const target of loopbackTargets(input.expectedPort)) targets.set(endpointKey(target), target);
  }

  const listenersByPort = groupBy(observations.listeners, ({ endpoint }) => endpoint.port);
  const listenersByBind = groupBy(observations.listeners, ({ endpoint }) => endpointKey(endpoint));
  const processesByPid = groupBy(
    observations.pm2.filter((app) => app.state === "observed"), ({ pid }) => pid,
  );
  const tcpByEndpoint = new Map(observations.tcp.map((probe) => [endpointKey(probe.target), probe]));
  const httpByEndpoint = groupBy(observations.http, ({ target }) => endpointKey(target));

  const endpoints: EndpointEvidence[] = [...targets].map(([key, target]) => {
    const listeners = (listenersByPort.get(target.port) ?? []).flatMap((bind) => {
      const match = matchListener(bind.endpoint, target);
      if (!match) return [];
      const process = verifiedOwner(bind);
      return [{ bind, match, ...(process ? { process } : {}) }];
    });
    const tcp = tcpByEndpoint.get(key);
    return { target, listeners, ...(tcp ? { tcp } : {}), http: httpByEndpoint.get(key) ?? [] };
  });

  const sites = [...routesByDomain].map(([domain, routes]) => ({ domain, routes }));
  const expectedPort = input.expectedPort === undefined ? undefined : selectExpectedPort(
    input.expectedPort, observations.routes, sites.map(({ domain }) => domain), completeRoutingCoverage,
  );
  return { sites, endpoints, ...(expectedPort ? { expectedPort } : {}) };

  function verifiedOwner(bind: TcpListener): { name: string; pid: number } | undefined {
    if (bind.pid === undefined) return undefined;
    const key = endpointKey(bind.endpoint);
    const observedOwners = listenersByBind.get(key) ?? [];
    if (observedOwners.some((owner) => owner.pid !== bind.pid)) return undefined;
    const processes = processesByPid.get(bind.pid);
    const app = processes?.[0];
    // PM2 also has to have verified this exact bind against the same PID.
    if (processes?.length !== 1 || !app?.listeners.some((endpoint) => endpointKey(endpoint) === key)) {
      return undefined;
    }
    return { name: app.name, pid: app.pid };
  }
}

function selectExpectedPort(
  port: number,
  routes: readonly NginxRoute[],
  candidateDomains: readonly string[],
  completeRoutingCoverage: boolean,
): ExpectedPortScope {
  let comparison: ExpectedPortScope["comparison"];
  const distinct = new Set(routes.map((route, index) => route[nginxProxyGroup] ?? index));
  if (distinct.size > 1) comparison = { status: "skipped", reason: "ambiguous-routes" };
  else if (!completeRoutingCoverage) comparison = { status: "skipped", reason: "incomplete-routing-coverage" };
  else if (!routes.length) comparison = { status: "skipped", reason: "no-route" };
  else comparison = { status: "selected", route: routes[0] };
  return { port, candidateDomains, comparison };
}

function groupBy<Item, Key>(items: readonly Item[], getKey: (item: Item) => Key): Map<Key, Item[]> {
  const groups = new Map<Key, Item[]>();
  for (const item of items) {
    const key = getKey(item);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return groups;
}
