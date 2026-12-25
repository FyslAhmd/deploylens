import { isIP } from "node:net";

export function normalizeHostname(value: string): string | undefined {
  const hostname = value.replace(/\.$/u, "");
  const label = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;

  if (hostname.length > 253 || isIP(hostname) || !hostname.split(".").every((part) => label.test(part))) {
    return undefined;
  }
  return hostname.toLowerCase();
}
