import type { ListenerMatch, TcpEndpoint } from "./scan-model.js";

export function endpointKey({ address, port }: TcpEndpoint): string {
  return `${address}\0${port}`;
}

export function loopbackTargets(port: number): TcpEndpoint[] {
  return [{ address: "127.0.0.1", port }, { address: "::1", port }];
}

export function matchListener(bind: TcpEndpoint, target: TcpEndpoint): ListenerMatch | undefined {
  if (bind.port !== target.port) return undefined;
  if (bind.address === target.address) return "exact";
  if (bind.address === "*") return "unspecified-family-wildcard";
  if ((bind.address === "0.0.0.0" && target.address === "127.0.0.1")
    || (bind.address === "::" && target.address === "::1")) {
    return "address-family-wildcard";
  }
  return undefined;
}
