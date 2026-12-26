import { collectNetworkProbes } from "./network-probes.js";
import { collectNginxRoutes } from "./nginx-routes.js";
import { collectPm2Processes } from "./pm2-processes.js";
import type { CollectorResult, NginxRoute, ScanInput } from "./scan-model.js";
import { collectTcpListeners } from "./tcp-listeners.js";

type NginxResult = Extract<CollectorResult, { collector: "nginx" }>;
type ListenerResult = Extract<CollectorResult, { collector: "listeners" }>;
type Pm2Result = Extract<CollectorResult, { collector: "pm2" }>;
type ProbeResult = Extract<CollectorResult, { collector: "tcp" | "http" }>;

interface LiveCollectors {
  nginx: (configDir?: string, domain?: string) => Promise<NginxResult>;
  listeners: () => Promise<ListenerResult>;
  pm2: (readListeners: (refresh?: boolean) => Promise<ListenerResult>) => Promise<Pm2Result>;
  probes: (input: ScanInput, routes: readonly NginxRoute[]) => Promise<readonly ProbeResult[]>;
}

const liveCollectors: LiveCollectors = {
  nginx: (configDir, domain) => collectNginxRoutes({ configDir, domain }),
  listeners: collectTcpListeners,
  pm2: (collectListeners) => collectPm2Processes({ collectListeners }),
  probes: collectNetworkProbes,
};

export async function collectLiveFacts(
  input: ScanInput,
  collectors: LiveCollectors = liveCollectors,
): Promise<readonly CollectorResult[]> {
  const nginx = withFallback(() => collectors.nginx(input.nginxConfigDir, input.domain), {
    collector: "nginx", status: "skipped", reason: "Nginx route collection failed.", facts: [],
  });

  let listenerSnapshot: Promise<ListenerResult> | undefined;
  function readListeners(refresh = false) {
    if (refresh || !listenerSnapshot) {
      listenerSnapshot = withFallback(collectors.listeners, {
        collector: "listeners", status: "skipped", reason: "TCP listener collection failed.", facts: [],
      });
    }
    return listenerSnapshot;
  }

  const pm2 = withFallback(() => collectors.pm2(readListeners), {
    collector: "pm2", status: "skipped", reason: "PM2 process collection failed.", facts: [],
  });
  // PM2 requests its socket snapshot between process reads. If it skips early, read it anyway.
  const listeners = pm2.then(() => readListeners());

  const probeFallback: ProbeResult[] = [
    { collector: "tcp", status: "skipped", reason: "TCP probe collection failed.", facts: [] },
  ];
  if (input.healthPath !== undefined) {
    probeFallback.push({ collector: "http", status: "skipped", reason: "HTTP probe collection failed.", facts: [] });
  }
  const probes = nginx.then(({ facts }) => withFallback(() => collectors.probes(input, facts), probeFallback));

  const [nginxResult, listenerResult, pm2Result, probeResults] = await Promise.all([nginx, listeners, pm2, probes]);
  return [nginxResult, listenerResult, pm2Result, ...probeResults];
}

async function withFallback<Result>(collect: () => Promise<Result>, fallback: Result): Promise<Result> {
  try {
    return await collect();
  } catch {
    return fallback;
  }
}
