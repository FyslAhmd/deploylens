import { formatEndpoint } from "./endpoint-format.js";
import type { FindingStatus, ScanReport } from "./scan-model.js";

const priority: Record<FindingStatus, number> = { fail: 0, warn: 1, skip: 2, pass: 3 };

export function formatTerminalReport(report: ScanReport): string {
  const findings = [...report.findings].sort((left, right) => priority[left.status] - priority[right.status]);
  const lines: string[] = [];

  for (const finding of findings) {
    lines.push(`[${finding.status.toUpperCase()}] ${finding.id} ${finding.title}`);
    for (const evidence of finding.evidence) {
      lines.push(`  Evidence: ${evidence}`);
    }
    if (finding.nextStep) {
      lines.push(`  Next step: ${finding.nextStep}`);
    }
    lines.push("");
  }

  const { coverage, counts } = report.summary;
  lines.push(`Checks: ${counts.pass} passed, ${counts.warn} warned, ${counts.fail} failed, ${counts.skip} skipped`);
  lines.push(`Collector coverage: ${coverage}`);
  for (const item of report.coverage) {
    const reason = item.status === "ok" ? "" : ` — ${item.reason}`;
    lines.push(`  ${item.collector}: ${item.status}${reason}`);
  }
  lines.push(`Scope: ${report.input.domain ?? "all observed sites"}`);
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

  return lines.join("\n");
}
