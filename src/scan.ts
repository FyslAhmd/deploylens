import type { ScanOptions } from "./cli-args.js";

const sampleDeployment = {
  domain: "api.example.test",
  nginxUpstream: "127.0.0.1:3000",
  appListener: "127.0.0.1:5000",
};

export function runScan({ json, ...input }: ScanOptions): void {
  if (json) {
    console.log(JSON.stringify({ mode: "sample", input, sampleDeployment }, null, 2));
    return;
  }

  console.log([
    "DeployLens sample scan",
    `Expected port: ${input.expectedPort ?? "none supplied"}`,
    `Domain filter: ${input.domain ?? "all sites"}`,
    `Health path: ${input.healthPath ?? "none supplied"}`,
    "",
    "Example deployment",
    `Site: ${sampleDeployment.domain}`,
    `Nginx upstream: ${sampleDeployment.nginxUpstream}`,
    `Application listener: ${sampleDeployment.appListener}`,
  ].join("\n"));
}
