import { readFileSync } from "node:fs";
import type { CollectorResult, ScanInput } from "./scan-model.js";

export function loadDemoFacts(input: ScanInput): readonly CollectorResult[] {
  const fixture = new URL("./demo-data.json", import.meta.url);
  const facts = JSON.parse(readFileSync(fixture, "utf8")) as CollectorResult[];
  if (input.healthPath !== undefined) {
    facts.push({
      collector: "http",
      status: "skipped",
      reason: "HTTP health probes are unavailable in the sample.",
      facts: [],
    });
  }
  return facts;
}
