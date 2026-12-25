import { stripVTControlCharacters } from "node:util";
import type { Finding, FindingStatus, ScanReport } from "./scan-model.js";

const priority: Record<FindingStatus, number> = { fail: 0, warn: 1, skip: 2, pass: 3 };

export function rankFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((left, right) =>
    priority[left.status] - priority[right.status]
    || Number(Boolean(right.nextStep)) - Number(Boolean(left.nextStep)),
  );
}

export function cleanOutputText(value: string): string {
  return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "");
}

export function formatJsonReport(report: ScanReport): string {
  return JSON.stringify(
    { mode: "live", ...report, findings: rankFindings(report.findings) },
    (_key, value: unknown) => typeof value === "string" ? cleanOutputText(value) : value,
    2,
  );
}
