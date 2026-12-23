import { normalizeHostname } from "./hostname.js";
import { loadNginxConfig } from "./nginx-config.js";
import type { NginxDirective } from "./nginx-syntax.js";
import type { CollectorResult, NginxRoute, TcpEndpoint } from "./scan-model.js";

type NginxResult = Extract<CollectorResult, { collector: "nginx" }>;

const routingModifiers = new Set(["include", "rewrite", "return", "try_files", "if", "internal"]);

export async function collectNginxRoutes({ configDir = "/etc/nginx" } = {}): Promise<NginxResult> {
  const { directives, limitations } = await loadNginxConfig(configDir);
  const servers = directives
    .filter((directive) => directive.name === "http")
    .flatMap((http) => http.children ?? [])
    .filter((directive) => directive.name === "server" && directive.children)
    .map((server) => ({
      directives: server.children ?? [],
      names: exactServerNames(server.children ?? []),
    }));

  const domainCounts = new Map<string, number>();
  for (const { names } of servers) {
    for (const name of names) {
      domainCounts.set(name, (domainCounts.get(name) ?? 0) + 1);
    }
  }

  const facts: NginxRoute[] = [];
  for (const server of servers) {
    if (!hasProxy(server.directives)) continue;
    const route = readRootProxy(server.directives);
    if (!route || server.names.size === 0) {
      limitations.add("One or more Nginx proxy routes use unsupported or incomplete routing.");
      continue;
    }
    for (const domain of server.names) {
      if (domainCounts.get(domain) !== 1) {
        limitations.add("Duplicate Nginx server names made one or more routes ambiguous.");
        continue;
      }
      facts.push({
        domain,
        location: "/",
        upstream: route.upstream,
        source: { kind: "on-disk-config", ...route.source },
      });
    }
  }

  if (limitations.size === 0) return { collector: "nginx", status: "ok", facts };
  const reason = [...limitations].join(" ");
  return facts.length > 0
    ? { collector: "nginx", status: "partial", reason, facts }
    : { collector: "nginx", status: "skipped", reason, facts: [] };
}

function exactServerNames(directives: readonly NginxDirective[]): Set<string> {
  const names = new Set<string>();
  for (const directive of directives) {
    if (directive.name !== "server_name") continue;
    for (const arg of directive.args) {
      const hostname = normalizeHostname(arg);
      if (hostname) names.add(hostname);
    }
  }
  return names;
}

function hasProxy(directives: readonly NginxDirective[]): boolean {
  return directives.some((directive) =>
    directive.name === "proxy_pass" || (directive.children !== undefined && hasProxy(directive.children)),
  );
}

function readRootProxy(directives: readonly NginxDirective[]): {
  upstream: TcpEndpoint;
  source: NginxDirective["source"];
} | undefined {
  if (directives.some((directive) => routingModifiers.has(directive.name))) return undefined;
  const locations = directives.filter((directive) => directive.name === "location");
  const roots = locations.filter(({ args }) => args.length === 1 && args[0] === "/");
  if (roots.length !== 1 || locations.some(({ args }) =>
    args[0]?.startsWith("~") || (args.length > 1 && args[1] === "/"),
  )) {
    return undefined;
  }

  const children = roots[0].children;
  if (!children || children.some((directive) => directive.children || routingModifiers.has(directive.name))) {
    return undefined;
  }

  const proxies = children.filter((directive) => directive.name === "proxy_pass");
  if (proxies.length !== 1 || proxies[0].args.length !== 1) return undefined;
  const [proxy] = proxies;
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\]):(\d{1,5})$/u.exec(proxy.args[0]);
  if (!match) return undefined;

  const port = Number(match[2]);
  if (port < 1 || port > 65535) return undefined;
  return {
    upstream: { address: match[1] === "[::1]" ? "::1" : match[1], port },
    source: proxy.source,
  };
}
