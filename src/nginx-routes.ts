import { isIP } from "node:net";
import type { CommandRunner } from "./command-runner.js";
import { normalizeHostname } from "./hostname.js";
import { discoverNginxConfig } from "./nginx-config.js";
import type { NginxDirective } from "./nginx-syntax.js";
import { nginxProxyGroup, type CollectorResult, type NginxRoute, type TcpEndpoint } from "./scan-model.js";

type NginxResult = Extract<CollectorResult, { collector: "nginx" }>;

const routingModifiers = new Set(["include", "rewrite", "return", "try_files", "if", "internal"]);

interface NginxOptions {
  configDir?: string;
  domain?: string;
  run?: CommandRunner;
}

export async function collectNginxRoutes({ configDir, domain: requestedDomain, run }: NginxOptions = {}): Promise<NginxResult> {
  const { directives, limitations } = await discoverNginxConfig(configDir, run);
  const http = directives
    .filter((directive) => directive.name === "http")
    .flatMap((block) => block.children ?? []);
  const upstreams = singleUpstreams(http);
  const servers = http
    .filter((directive) => directive.name === "server" && directive.children)
    .map((server) => {
      const directives = server.children ?? [];
      const names = directives.filter(({ name }) => name === "server_name").flatMap(({ args }) => args);
      const exact = names.map(normalizeHostname);
      return {
        directives, source: server.source, binds: readBinds(directives),
        names: new Set(exact.filter((name): name is string => name !== undefined)),
        exactOnly: exact.length > 0 && exact.every((name) => name !== undefined),
      };
    });

  const facts: NginxRoute[] = [];
  for (const server of servers) {
    if (requestedDomain && server.exactOnly && !server.names.has(requestedDomain)) continue;
    if (!hasProxy(server.directives)) continue;
    const route = readRootProxy(server.directives, upstreams);
    const location = `${server.source.file}:${server.source.line}`;
    if ("reason" in route || server.names.size === 0) {
      const reason = "reason" in route ? route.reason : "an exact server name is required";
      const source = route.source ?? server.source;
      limitations.add(`Nginx proxy routes use unsupported or incomplete routing (${source.file}:${source.line}): ${reason}.`);
      continue;
    }
    const source = { kind: "on-disk-config" as const, ...route.source };
    const aliases = server.names.size > 1 && !requestedDomain ? {} : undefined;
    for (const domain of server.names) {
      if (requestedDomain && domain !== requestedDomain) continue;
      if (servers.some((other) => server !== other && other.names.has(domain) && overlaps(server.binds, other.binds))) {
        limitations.add(`Duplicate Nginx server names on overlapping listeners made routing ambiguous (${location}).`);
        continue;
      }
      facts.push({
        ...(aliases && { [nginxProxyGroup]: aliases }),
        domain,
        location: "/",
        upstream: route.upstream,
        source,
      });
    }
  }

  if (limitations.size === 0) return { collector: "nginx", status: "ok", facts };
  const reason = [...limitations].join(" ");
  return facts.length > 0
    ? { collector: "nginx", status: "partial", reason, facts }
    : { collector: "nginx", status: "skipped", reason, facts: [] };
}

interface Bind {
  address: string;
  port: number;
}

function readBinds(directives: readonly NginxDirective[]): Bind[] | undefined {
  const listens = directives.filter(({ name }) => name === "listen");
  if (!listens.length) return [{ address: "*", port: 80 }, { address: "*", port: 8000 }];
  const binds: Bind[] = [];
  for (const { args: [value] } of listens) {
    if (!value) return undefined;
    const match = /^((?:\[[^\]]+\]|[^:]+)):(\d+)$/u.exec(value);
    let address = /^\d+$/u.test(value) ? "*" : (match?.[1] ?? value).replace(/^\[|\]$/gu, "");
    const port = Number(/^\d+$/u.test(value) ? value : match?.[2] ?? 80);
    if (port < 1 || port > 65535 || address.includes("%") || (address !== "*" && !isIP(address))) return undefined;
    if (isIP(address) === 6) address = new URL(`http://[${address}]`).hostname.slice(1, -1);
    // Wildcard and mapped addresses may overlap a bind in another family.
    if (address === "::" || address === "0.0.0.0" || address.startsWith("::ffff:")) address = "*";
    binds.push({ address, port });
  }
  return binds;
}

function overlaps(left: Bind[] | undefined, right: Bind[] | undefined): boolean {
  return !left || !right || left.some((a) => right.some((b) => a.port === b.port
    && (a.address === b.address || a.address === "*" || b.address === "*")));
}

function singleUpstreams(directives: readonly NginxDirective[]): Map<string, TcpEndpoint> {
  const upstreams = new Map<string, TcpEndpoint>();
  const seen = new Set<string>();
  for (const { name, args, children } of directives) {
    if (name !== "upstream" || args.length !== 1) continue;
    const key = args[0].toLowerCase();
    if (seen.has(key)) upstreams.delete(key);
    else if (children?.length === 1 && children[0].name === "server" && children[0].args.length === 1) {
      const target = localEndpoint(children[0].args[0]);
      if (target) upstreams.set(key, target);
    }
    seen.add(key);
  }
  return upstreams;
}

function hasProxy(directives: readonly NginxDirective[]): boolean {
  return directives.some((directive) =>
    directive.name === "proxy_pass" || (directive.children !== undefined && hasProxy(directive.children)),
  );
}

type ProxyRoute = { upstream: TcpEndpoint; source: NginxDirective["source"] }
  | { reason: string; source?: NginxDirective["source"] };

function readRootProxy(directives: readonly NginxDirective[], upstreams: ReadonlyMap<string, TcpEndpoint>): ProxyRoute {
  const serverModifier = directives.find((directive) => routingModifiers.has(directive.name));
  if (serverModifier) return { reason: `cannot resolve server-level ${serverModifier.name}`, source: serverModifier.source };
  const locations = directives.filter((directive) => directive.name === "location");
  const roots = locations.filter(({ args }) => args.length === 1 && args[0] === "/");
  if (roots.length !== 1 || locations.some(({ args }) =>
    args[0]?.startsWith("~") || (args.length > 1 && args[1] === "/"),
  )) {
    return { reason: "cannot select a single root location" };
  }

  const children = roots[0].children;
  const modifier = children?.find((directive) => directive.children || routingModifiers.has(directive.name));
  if (modifier) return { reason: "cannot resolve a routing rule inside the root location", source: modifier.source };

  const proxies = children?.filter((directive) => directive.name === "proxy_pass") ?? [];
  if (proxies.length !== 1 || proxies[0].args.length !== 1) {
    return { reason: "expected one proxy_pass in the root location", source: roots[0].source };
  }
  const [proxy] = proxies;
  const url = proxy.args[0];
  if (!url.startsWith("http://")) return { reason: "proxy_pass must use a supported HTTP target", source: proxy.source };
  const target = url.slice("http://".length);
  const upstream = localEndpoint(target) ?? upstreams.get(target.toLowerCase());
  return upstream ? { upstream, source: proxy.source }
    : { reason: "proxy_pass does not resolve to a single supported loopback endpoint", source: proxy.source };
}

function localEndpoint(value: string): TcpEndpoint | undefined {
  const match = /^(127\.0\.0\.1|\[::1\]):(\d{1,5})$/u.exec(value);
  if (!match) return undefined;

  const port = Number(match[2]);
  if (port < 1 || port > 65535) return undefined;
  return { address: match[1] === "[::1]" ? "::1" : match[1], port };
}
