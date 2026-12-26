import { formatEndpoint } from "./endpoint-format.js";
import { endpointKey } from "./endpoint-identity.js";
import { cleanOutputText, rankFindings } from "./report-output.js";
import type { Finding, NginxRoute, ScanReport } from "./scan-model.js";

export function formatTerminalReport(report: ScanReport): string {
  const findings = rankFindings(report.findings);
  const lines: string[] = [];
  const { coverage, counts } = report.summary;
  if (counts.fail === 0 && counts.warn === 0) {
    const summary = counts.pass === 1 ? "1 check passed." : `${counts.pass} checks passed.`;
    lines.push(coverage === "unavailable"
      ? "No usable evidence was collected."
      : `${summary} Collector coverage is ${coverage}.`, "");
  }

  const related = findRelatedRouteFailures(report);
  if (related) {
    const { refused, mismatch, nextStep } = related;
    appendFinding(lines, refused, [mismatch], nextStep);
  }

  for (const finding of findings) {
    if (finding === related?.refused || finding === related?.mismatch) continue;
    appendFinding(lines, finding, [], finding.nextStep);
  }

  lines.push(`Checks: ${counts.pass} passed, ${counts.warn} warned, ${counts.fail} failed, ${counts.skip} skipped`);
  lines.push(`Collector coverage: ${coverage}`);
  for (const item of report.coverage) {
    lines.push(`  ${item.collector}: ${item.status}`);
  }
  lines.push(`Scope: ${report.input.domain ?? "all observed sites"}`);
  if (report.input.nginxConfigDir !== undefined) {
    lines.push(`Nginx configuration directory: ${report.input.nginxConfigDir}`);
  }
  lines.push("Probe source: local loopback");
  if (report.input.expectedPort !== undefined) {
    lines.push(`Expected application port: ${report.input.expectedPort}`);
  }
  if (report.input.healthPath !== undefined) {
    lines.push(`Requested health path: ${report.input.healthPath}`);
  }

  const { listeners, pm2, tcp } = report.observations;
  if (report.input.expectedPort !== undefined) {
    lines.push("", "Expected port TCP probes:");
    const expected = tcp.filter(({ target }) => target.port === report.input.expectedPort);
    for (const result of expected) {
      lines.push(`  ${formatEndpoint(result.target)} — ${result.outcome}`);
    }
    if (!expected.length) lines.push("  No result available.");
  }
  if (pm2.length) {
    lines.push("", "PM2 processes:");
    for (const app of pm2) {
      if (app.state === "observed") {
        const endpoints = app.listeners.map(formatEndpoint).join(", ");
        lines.push(`  ${app.name} — observed PID ${app.pid}${endpoints ? ` → ${endpoints}` : ""}`);
        for (const { endpoint, listenerPid, processChain } of app.listenerLineage ?? []) {
          lines.push(`    ${formatEndpoint(endpoint)} — listener PID ${listenerPid} (process chain ${processChain.join(" → ")})`);
        }
      } else {
        lines.push(`  ${app.name} — unverified. ${app.reason}`);
      }
    }
  }
  if (listeners.length) {
    lines.push("", `TCP listeners observed: ${listeners.length}`);
    const previewLimit = 12;
    for (const { endpoint, pid } of listeners.slice(0, previewLimit)) {
      lines.push(`  ${formatEndpoint(endpoint)}${pid === undefined ? "" : ` — PID ${pid}`}`);
    }
    if (listeners.length > previewLimit) {
      lines.push(`  ${listeners.length - previewLimit} more. Use --json for the full list.`);
    }
  }

  return lines.map(cleanOutputText).join("\n");
}

export function findRelatedRouteFailures(report: ScanReport): {
  refused: Finding;
  mismatch: Finding;
  nextStep?: string;
} | undefined {
  const mismatch = report.findings.find((finding) => finding.id === "DEP001" && finding.status === "fail");
  const route = mismatch?.route;
  if (!mismatch || !route) return undefined;
  const refused = report.findings.find((finding) =>
    finding.id === "DEP003" && finding.status === "fail" && finding.route && sameRoute(route, finding.route),
  );
  if (!refused) return undefined;

  const canReachExpected = report.observations.tcp.some(({ target, outcome }) =>
    outcome === "reachable" && target.address === route.upstream.address && target.port === report.input.expectedPort,
  );
  return {
    refused,
    mismatch,
    nextStep: canReachExpected ? mismatch.nextStep ?? refused.nextStep : refused.nextStep ?? mismatch.nextStep,
  };
}

function sameRoute(left: NginxRoute, right: NginxRoute): boolean {
  return left.domain === right.domain && left.location === right.location
    && endpointKey(left.upstream) === endpointKey(right.upstream)
    && left.source.file === right.source.file && left.source.line === right.source.line;
}

function appendFinding(lines: string[], lead: Finding, related: readonly Finding[], nextStep?: string): void {
  const ids = [lead.id, ...related.map(({ id }) => id)].join(" + ");
  lines.push(`[${lead.status.toUpperCase()}] ${ids} ${lead.title}`);
  if (nextStep) lines.push(`  Next step: ${nextStep}`);
  for (const evidence of new Set([...lead.evidence, ...related.flatMap((finding) => finding.evidence)])) {
    lines.push(`  Evidence: ${evidence}`);
  }
  lines.push("");
}
