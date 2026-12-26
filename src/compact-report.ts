import { formatEndpoint } from "./endpoint-format.js";
import { cleanOutputText, rankFindings } from "./report-output.js";
import type { FindingStatus, ScanReport } from "./scan-model.js";
import { findRelatedRouteFailures } from "./terminal-report.js";

const marks = {
  pass: { symbol: "✓", color: 32 },
  warn: { symbol: "!", color: 33 },
  fail: { symbol: "✗", color: 31 },
  skip: { symbol: "?", color: 36 },
};

export function formatCompactReport(report: ScanReport, color = false): string {
  const { domain, expectedPort, healthPath } = report.input;
  const scope =
    expectedPort === undefined
      ? (domain ?? "Server overview")
      : `Port ${expectedPort}`;
  const heading =
    domain && expectedPort !== undefined ? `${scope} · ${domain}` : scope;
  const lines = [`DeployLens · ${cleanOutputText(heading)}`, ""];
  const findings = rankFindings(report.findings);
  const related = findRelatedRouteFailures(report);
  const comparison = report.topology.expectedPort?.comparison;
  let nextStep =
    related?.nextStep ?? findings.find((finding) => finding.nextStep)?.nextStep;

  const tcp = findings.find(({ id }) => id === "DEP007");
  if (tcp)
    row(tcp.status, "TCP", tcp.title.replace(/^Expected port /u, "Port "));

  for (const finding of findings) {
    const { route, status, id } = finding;
    if (
      !route ||
      (id !== "DEP001" && id !== "DEP003") ||
      finding === related?.mismatch
    )
      continue;
    if (id === "DEP001" && status === "pass") continue;
    if (
      expectedPort !== undefined &&
      route.upstream.port !== expectedPort &&
      (status === "pass" || status === "skip")
    )
      continue;
    const message =
      finding === related?.refused
        ? `${route.domain} points to port ${route.upstream.port} instead of ${expectedPort}. The connection was refused.`
        : id === "DEP003"
          ? `${finding.title} (port ${route.upstream.port})`
          : finding.title;
    row(status, "Nginx", message);
  }

  if (
    comparison?.status === "skipped" ||
    !report.observations.routes.length ||
    incomplete("nginx")
  ) {
    if (comparison?.status === "skipped") {
      const messages = {
        "ambiguous-routes":
          "Several routes match this scan. Pick one with --domain to check its port.",
        "no-route": `No supported route was found to compare with port ${expectedPort}.`,
        "incomplete-routing-coverage": `Couldn’t verify which route forwards to port ${expectedPort}.`,
      };
      row("skip", "Nginx", messages[comparison.reason]);
    } else {
      row(
        "skip",
        "Nginx",
        incomplete("nginx")
          ? "Some Nginx routes could not be read or interpreted."
          : "No supported proxy routes found.",
      );
    }
    if (incomplete("nginx"))
      nextStep ??= "Check the Nginx proxy rule for your app’s hostname.";
  }

  const health = report.findings.filter(({ id }) => id === "DEP006");
  for (const [index, result] of report.observations.http.entries()) {
    const finding = health[index];
    if (!finding) continue;
    const target =
      report.observations.http.length > 1
        ? ` on ${formatEndpoint(result.target)}`
        : "";
    const message =
      result.outcome === "response"
        ? `${result.path}${target} returned HTTP ${result.statusCode}${finding.status === "pass" ? "" : ` · ${finding.title}`}`
        : `${result.path}${target} · ${finding.title}`;
    row(finding.status, "HTTP", message);
  }
  if (healthPath && (!health.length || incomplete("http"))) {
    row(
      "skip",
      "HTTP",
      health.length
        ? "Some health requests could not be checked."
        : `${healthPath} could not be checked.`,
    );
  }

  const apps = report.observations.pm2.filter(
    ({ state }) => state === "observed",
  );
  if (expectedPort !== undefined) {
    const links = report.topology.endpoints
      .filter(({ target }) => target.port === expectedPort)
      .flatMap(({ listeners }) => listeners.flatMap(({ process }) => process ? [process] : []));
    const owners = new Set(links.map(({ name }) => name));
    if (owners.size) {
      const viaChild = links.every(({ listenerPid }) => listenerPid !== undefined);
      row(
        "pass",
        "PM2",
        `${[...owners].join(", ")} linked to port ${expectedPort}${viaChild ? " through a child process" : ""}.`,
      );
    } else {
      const observed =
        apps.length === 1
          ? `Observed ${apps[0].name}. `
          : apps.length
            ? `Observed ${apps.length} apps. `
            : "";
      row(
        "skip",
        "PM2",
        `${observed}Ownership of port ${expectedPort} is unverified.`,
      );
    }
  } else if (apps.length) {
    row(
      "pass",
      "PM2",
      apps.length === 1
        ? `Observed ${apps[0].name}.`
        : `Observed ${apps.length} apps.`,
    );
  }
  if (incomplete("pm2") && expectedPort === undefined)
    row("skip", "PM2", "PM2 information is incomplete.");
  if (incomplete("listeners"))
    row("skip", "Listeners", "The local listener list is incomplete.");
  if (incomplete("tcp") && report.observations.routes.length)
    row("skip", "TCP", "Some connections could not be checked.");

  if (nextStep) lines.push("", `Next check  ${cleanOutputText(nextStep)}`);
  const { counts, coverage } = report.summary;
  const countsText = [
    `${counts.pass} passed`,
    counts.warn && `${counts.warn} warned`,
    `${counts.fail} failed`,
    counts.skip && `${counts.skip} skipped`,
  ]
    .filter(Boolean)
    .join(" · ");
  lines.push(
    "",
    `Scan checks  ${countsText} · ${coverage} coverage`,
    "Details  --verbose   JSON  --json",
  );
  return lines.join("\n");

  function incomplete(
    collector: ScanReport["coverage"][number]["collector"],
  ): boolean {
    return report.coverage.some(
      (item) => item.collector === collector && item.status !== "ok",
    );
  }

  function row(status: FindingStatus, label: string, message: string): void {
    const { symbol, color: code } = marks[status];
    const mark = color ? `\x1b[${code}m${symbol}\x1b[0m` : symbol;
    lines.push(`${mark} ${label.padEnd(10)} ${cleanOutputText(message)}`);
  }
}
