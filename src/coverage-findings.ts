import type { CollectorResult, Finding } from "./scan-model.js";

const checks = {
  nginx: { id: "COV001", name: "Nginx route" },
  listeners: { id: "COV002", name: "TCP listener" },
  pm2: { id: "COV003", name: "PM2 process" },
  tcp: { id: "COV004", name: "TCP probe" },
  http: { id: "COV005", name: "HTTP health probe" },
} satisfies Record<CollectorResult["collector"], { id: string; name: string }>;

export function checkCoverage(collectors: readonly CollectorResult[]): Finding[] {
  const findings: Finding[] = [];
  for (const result of collectors) {
    if (result.status === "ok") continue;
    const { id, name } = checks[result.collector];
    findings.push({
      id,
      status: "skip",
      title: result.status === "partial" ? `${name} coverage is partial` : `${name} collection was skipped`,
      evidence: [result.reason],
    });
  }
  return findings;
}
