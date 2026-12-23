import { isIP } from "node:net";

export function normalizeHostname(value: string): string | undefined {
  const hostname = value.replace(/\.$/u, "").toLowerCase();
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

  if (hostname.length > 253 || isIP(hostname) || !hostname.split(".").every((part) => label.test(part))) {
    return undefined;
  }
  return hostname;
}
