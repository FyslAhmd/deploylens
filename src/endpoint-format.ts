import type { TcpEndpoint } from "./scan-model.js";

export function formatEndpoint({ address, port }: TcpEndpoint): string {
  return address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`;
}
