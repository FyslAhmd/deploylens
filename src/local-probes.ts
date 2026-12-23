import { request } from "node:http";
import { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { isLocalHealthPath } from "./health-path.js";
import type { HttpProbeResult, TcpEndpoint, TcpProbeOutcome, TcpProbeResult } from "./scan-model.js";

export function isLoopbackEndpoint(target: TcpEndpoint): boolean {
  return (target.address === "127.0.0.1" || target.address === "::1")
    && Number.isInteger(target.port) && target.port >= 1 && target.port <= 65535;
}

export function probeTcp(target: TcpEndpoint, timeoutMs: number): Promise<TcpProbeResult> {
  if (!isLoopbackEndpoint(target)) return Promise.resolve({ target, outcome: "unknown" });

  return new Promise((resolve) => {
    const startedAt = performance.now();
    const socket = new Socket();
    let finished = false;
    const timer = setTimeout(() => finish({ outcome: "timeout" }), timeoutMs);

    function finish(outcome: TcpProbeOutcome) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ target, ...outcome, elapsedMs: elapsedSince(startedAt) });
    }

    socket.once("connect", () => finish({ outcome: "reachable" }));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") finish({ outcome: "refused" });
      else if (error.code === "ETIMEDOUT") finish({ outcome: "timeout" });
      else if (error.code === "EAFNOSUPPORT") finish({ outcome: "unknown", reason: "address-family-unavailable" });
      else finish({ outcome: "unknown" });
    });
    socket.once("close", () => finish({ outcome: "unknown" }));
    socket.connect({ host: target.address, port: target.port });
  });
}

export function probeHttp(target: TcpEndpoint, path: string, timeoutMs: number): Promise<HttpProbeResult> {
  if (!isLoopbackEndpoint(target) || !isLocalHealthPath(path)) {
    return Promise.resolve({ target, path, outcome: "unknown" });
  }

  // Use URL only to encode the path. The request always uses the explicit loopback address.
  const pathname = new URL(path, "http://127.0.0.1").pathname;
  if (!isLocalHealthPath(pathname)) {
    return Promise.resolve({ target, path, outcome: "unknown" });
  }

  return new Promise((resolve) => {
    const startedAt = performance.now();
    let finished = false;
    const req = request({
      hostname: target.address,
      port: target.port,
      path: pathname,
      method: "GET",
      agent: false,
      maxHeaderSize: 16 * 1024,
    }, (response) => {
      const statusCode = response.statusCode;
      response.destroy();
      finish(statusCode === undefined ? { outcome: "unknown" } : { outcome: "response", statusCode });
    });
    const timer = setTimeout(() => finish({ outcome: "timeout" }), timeoutMs);

    type Outcome = { outcome: "response"; statusCode: number }
      | { outcome: "timeout" | "connection-error" | "unknown" };

    function finish(outcome: Outcome) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      req.destroy();
      resolve({ target, path, ...outcome, elapsedMs: elapsedSince(startedAt) });
    }

    req.once("error", (error: NodeJS.ErrnoException) => {
      finish({ outcome: error.code === "ETIMEDOUT" ? "timeout" : "connection-error" });
    });
    req.once("close", () => finish({ outcome: "connection-error" }));
    req.once("upgrade", (_response, socket) => {
      socket.destroy();
      finish({ outcome: "unknown" });
    });
    req.end();
  });
}

function elapsedSince(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}
