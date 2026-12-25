import type {
  CollectorCoverage,
  CollectorResult,
  DeploymentTopology,
  Finding,
  ScanInput,
  ScanObservations,
  ScanReport,
} from "./scan-model.js";

export const exitCodes = {
  ok: 0,
  failedCheck: 1,
  noEvidence: 2,
  invalidUsage: 2,
} as const;

export function createScanReport(
  { expectedPort, domain, healthPath, nginxConfigDir }: ScanInput,
  collectors: readonly CollectorResult[],
  findings: readonly Finding[],
  observations: ScanObservations,
  topology: DeploymentTopology,
): ScanReport {
  const coverage = collectors.map((result): CollectorCoverage => {
    if (result.status === "ok") {
      return { collector: result.collector, status: "ok" };
    }
    return { collector: result.collector, status: result.status, reason: result.reason };
  });

  const hasEvidence = collectors.some(hasUsableEvidence);
  const counts = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const finding of findings) {
    counts[finding.status] += 1;
  }

  let coverageStatus: ScanReport["summary"]["coverage"] = "unavailable";
  if (hasEvidence) {
    coverageStatus = coverage.every((item) => item.status === "ok") ? "complete" : "partial";
  }

  return {
    schemaVersion: 1,
    probeSource: "local-loopback",
    input: { expectedPort, domain, healthPath, ...(nginxConfigDir === undefined ? {} : { nginxConfigDir }) },
    coverage,
    observations,
    topology,
    findings,
    summary: { coverage: coverageStatus, counts },
  };
}

export function getScanExitCode(report: ScanReport): 0 | 1 | 2 {
  if (report.summary.coverage === "unavailable") {
    return exitCodes.noEvidence;
  }
  return report.summary.counts.fail > 0 ? exitCodes.failedCheck : exitCodes.ok;
}

function hasUsableEvidence(result: CollectorResult): boolean {
  if (result.status === "skipped") {
    return false;
  }

  switch (result.collector) {
    case "tcp":
    case "http":
      return result.facts.some((probe) => probe.outcome !== "unknown");
    case "pm2":
      if (result.facts.length > 0) {
        return result.facts.some((process) => process.state === "observed");
      }
      return result.status === "ok";
    default:
      // A completed inventory check can verify that its collection is empty.
      return result.status === "ok" || result.facts.length > 0;
  }
}
