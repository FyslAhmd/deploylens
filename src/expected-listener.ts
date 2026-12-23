import { formatEndpoint } from "./endpoint-format.js";
import {
  endpointKey,
  loopbackTargets,
  matchListener,
} from "./endpoint-identity.js";
import type {
  CollectorResult,
  EndpointEvidence,
  Finding,
  TcpProbeResult,
} from "./scan-model.js";

type ListenerInventory = Extract<CollectorResult, { collector: "listeners" }>;

export function checkExpectedListener(
  port: number,
  endpoints: ReadonlyMap<string, EndpointEvidence>,
  inventory: ListenerInventory | undefined,
): Finding {
  const loopbacks = loopbackTargets(port).map((target) => ({
    target,
    probe: endpoints.get(endpointKey(target))?.tcp,
  }));
  const binds =
    inventory?.facts.filter(({ endpoint }) => endpoint.port === port) ?? [];
  const evidence = loopbacks.map(
    ({ target, probe }) =>
      `TCP probe to ${formatEndpoint(target)}: ${describeProbe(probe)}.`,
  );

  for (const { endpoint, pid } of binds) {
    evidence.push(
      pid === undefined
        ? `Listener observed at ${formatEndpoint(endpoint)}. Process ownership is unknown.`
        : `Listener observed at ${formatEndpoint(endpoint)} with PID ${pid}.`,
    );
  }
  if (binds.length) {
    evidence.push(
      "These observations do not establish which process the user intended to run.",
    );
  } else if (inventory?.status === "ok") {
    evidence.push(
      `The local network namespace listener inventory shows no TCP bind on port ${port}.`,
    );
  }
  if (inventory?.status !== "ok") {
    const limitation =
      inventory?.reason ?? "No TCP listener inventory was collected.";
    evidence.push(`TCP listener inventory is incomplete. ${limitation}`);
  }

  const reachable = loopbacks.filter(
    ({ probe }) => probe?.outcome === "reachable",
  );
  if (reachable.length) {
    const families = reachable
      .map(({ target }) => (target.address === "::1" ? "IPv6" : "IPv4"))
      .join(" and ");
    return {
      id: "DEP007",
      status: "pass",
      title: `Expected port ${port} is reachable on ${families} loopback`,
      evidence,
    };
  }

  const applicable = loopbacks.filter(
    ({ probe }) =>
      !(
        probe?.outcome === "unknown" &&
        probe.reason === "address-family-unavailable"
      ),
  );
  const allRefused =
    applicable.length > 0 &&
    applicable.every(({ probe }) => probe?.outcome === "refused");
  if (allRefused && binds.length) {
    const otherAddress = binds.every(
      ({ endpoint }) =>
        !loopbacks.some(({ target }) => matchListener(endpoint, target)),
    );
    return {
      id: "DEP007",
      status: "warn",
      title: otherAddress
        ? `Port ${port} is bound on another address. Loopback connections were refused`
        : `Port ${port} has an observed listener. Loopback connections were refused`,
      evidence,
      nextStep:
        "Verify which address the intended application should bind to and retry the loopback check.",
    };
  }
  if (allRefused && inventory?.status === "ok") {
    return {
      id: "DEP007",
      status: "fail",
      title: `No TCP listener was observed on expected port ${port}`,
      evidence,
      nextStep: `Check whether the intended application is configured to listen on port ${port}.`,
    };
  }
  if (applicable.some(({ probe }) => probe?.outcome === "timeout")) {
    return {
      id: "DEP007",
      status: "warn",
      title: `Loopback reachability on expected port ${port} is uncertain`,
      evidence,
    };
  }
  return {
    id: "DEP007",
    status: "skip",
    title: `Expected port ${port} could not be verified`,
    evidence,
  };
}

function describeProbe(probe: TcpProbeResult | undefined): string {
  if (!probe) return "no result available";
  if (probe.outcome === "unknown") {
    return probe.reason === "address-family-unavailable"
      ? "address family unavailable"
      : "result unknown";
  }
  if (probe.outcome === "timeout") return "timed out";
  return probe.outcome;
}
