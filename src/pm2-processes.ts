import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { runCommand, type CommandRunner } from "./command-runner.js";
import { endpointKey } from "./endpoint-identity.js";
import { findLineage, readProcTask, sameLineage, taskSnapshot, type ReadTask } from "./pm2-lineage.js";
import { isOwnedDirectory, listAppPidFiles, readPidFile, samePidFile } from "./pm2-pid-files.js";
import type { CollectorResult, Pm2ListenerLineage, Pm2ProcessObservation, TcpEndpoint, TcpListener } from "./scan-model.js";
import { collectTcpListeners } from "./tcp-listeners.js";

type Pm2Result = Extract<CollectorResult, { collector: "pm2" }>;
type ListenerResult = Extract<CollectorResult, { collector: "listeners" }>;

interface Pm2Options {
  pm2Home?: string;
  uid?: number;
  platform?: NodeJS.Platform;
  run?: CommandRunner;
  collectListeners?: (refresh?: boolean) => Promise<ListenerResult>;
  readTask?: ReadTask;
}

interface Task {
  ppid: number;
  uid: number;
  state: string;
  started: string;
  comm: string;
}

export async function collectPm2Processes({
  pm2Home = process.env.PM2_HOME || join(homedir(), ".pm2"),
  uid = process.geteuid?.(),
  platform = process.platform,
  run = runCommand,
  collectListeners = () => collectTcpListeners({ platform, run }),
  readTask = readProcTask,
}: Pm2Options = {}): Promise<Pm2Result> {
  if (platform !== "linux" || uid === undefined) {
    return skipped("PM2 PID verification requires Linux.");
  }

  const home = resolve(pm2Home);
  const pidDir = join(home, "pids");
  const daemonPath = join(home, "pm2.pid");
  if (!await isOwnedDirectory(home, uid)) {
    return skipped("The current user has no readable, owned PM2 home in the supported layout.");
  }
  const daemon = await readPidFile(daemonPath, uid);
  if (!daemon) return skipped("No valid, owned PM2 daemon PID file was visible.");
  if (!await isOwnedDirectory(pidDir, uid)) {
    return skipped("The PM2 app PID directory is missing, unreadable, or not owned by this user.");
  }

  let entries: Awaited<ReturnType<typeof listAppPidFiles>>;
  try {
    entries = await listAppPidFiles(pidDir);
  } catch {
    return skipped("The PM2 app PID directory could not be read.");
  }
  if (!entries.files.length) {
    return skipped(entries.incomplete
      ? "No PM2 app PID files matched the supported layout."
      : "No PM2 app PID files were visible for this user.");
  }

  const candidates = [];
  const pidCounts = new Map<number, number>();
  for (const file of entries.files) {
    const evidence = await readPidFile(file.path, uid);
    candidates.push({ ...file, evidence });
    if (evidence) pidCounts.set(evidence.pid, (pidCounts.get(evidence.pid) ?? 0) + 1);
  }

  const pids = [...new Set([daemon.pid, ...pidCounts.keys()])];
  const before = await processSnapshot(pids, run);
  if (!before) return skipped("The PM2 process snapshot could not be read with ps.");
  const daemonBefore = before.get(daemon.pid);
  if (!isLiveOwnedTask(daemonBefore, uid) || !/^PM2 v\d+\.\d+\.\d+/u.test(daemonBefore.comm)) {
    return skipped("The PM2 daemon PID did not identify a live, same-user PM2 daemon.");
  }

  // Observe sockets between the process snapshots to catch restarts across collection.
  const initialSockets = await collectListeners();
  const initial = listenerOwnership(initialSockets.status === "ok" ? initialSockets.facts : []);
  const appPids = new Set([...pidCounts].filter(([pid, count]) => {
    const task = before.get(pid);
    return count === 1 && isLiveOwnedTask(task, uid) && task.ppid === daemon.pid;
  }).map(([pid]) => pid));
  const chains = [];
  if (appPids.size) {
    const snapshot = taskSnapshot(readTask);
    for (const listenerPid of initial.byOwner.keys()) {
      if (pidCounts.has(listenerPid) || listenerPid === daemon.pid) continue;
      const chain = await findLineage(listenerPid, appPids, daemon.pid, uid, snapshot);
      if (chain) chains.push(chain);
    }
  }
  // A descendant can change before its ancestry is discovered. Observe its bind again
  // between two reads of the complete chain, including the daemon and app launcher.
  const sockets = chains.length ? await collectListeners(true) : initialSockets;
  const { byOwner, ambiguousOwners } = listenerOwnership(sockets.status === "ok" ? sockets.facts : []);
  const lineage = new Map<number, Pm2ListenerLineage[]>();
  const limitations = new Set<string>();
  const refreshed = taskSnapshot(readTask);
  for (const chain of chains) {
    const appPid = chain[1].pid;
    const listenerPid = chain[chain.length - 1].pid;
    const endpoints = stableListeners(listenerPid, initial.byOwner, byOwner);
    const unchanged = await sameLineage(chain, refreshed);
    if (!unchanged || endpoints.length !== initial.byOwner.get(listenerPid)?.length) {
      limitations.add("A PM2 descendant process chain or listener changed during collection.");
    }
    if (!unchanged || !endpoints.length) continue;
    const links = lineage.get(appPid) ?? [];
    links.push(...endpoints.map((endpoint) => ({ endpoint, listenerPid, processChain: chain.slice(1).map(({ pid }) => pid) })));
    lineage.set(appPid, links);
  }
  const after = await processSnapshot(pids, run);
  const daemonAfter = after?.get(daemon.pid);
  if (!isLiveOwnedTask(daemonAfter, uid) || !sameTask(daemonBefore, daemonAfter)
    || !samePidFile(daemon, await readPidFile(daemonPath, uid))) {
    return skipped("The PM2 daemon identity could not be reverified after listener collection.");
  }

  const facts: Pm2ProcessObservation[] = [];
  if (entries.incomplete) limitations.add("Some PM2 PID directory entries were unsupported or skipped.");
  if (sockets.status !== "ok") limitations.add("TCP listener ownership could not be verified for this scan.");

  for (const { name, path, evidence } of candidates) {
    let reason: string | undefined;
    if (!evidence) {
      reason = "The app PID file is unreadable, invalid, or not owned by this user.";
    } else if (pidCounts.get(evidence.pid) !== 1) {
      reason = "The PID appears in multiple PM2 app files.";
    } else {
      const first = before.get(evidence.pid);
      const latest = after?.get(evidence.pid);
      if (!isLiveOwnedTask(first, uid) || first.ppid !== daemon.pid) {
        reason = "The app PID did not identify a live, same-user child of the PM2 daemon.";
      } else if (!isLiveOwnedTask(latest, uid) || !sameTask(first, latest)
        || !samePidFile(evidence, await readPidFile(path, uid))) {
        reason = "The app PID evidence changed during collection.";
      }
    }
    if (!evidence || reason) {
      facts.push({ name, state: "unverified", reason: reason ?? "The app PID file could not be verified." });
      limitations.add("Some PM2 app processes could not be verified.");
      continue;
    }

    if (ambiguousOwners.has(evidence.pid) || initial.ambiguousOwners.has(evidence.pid)) {
      limitations.add("Some PM2 app sockets have ambiguous ownership.");
    }
    const direct = stableListeners(evidence.pid, initial.byOwner, byOwner);
    const descendants = lineage.get(evidence.pid);
    facts.push({ name, state: "observed", pid: evidence.pid,
      listeners: direct,
      ...(descendants && { listenerLineage: descendants }),
    });
  }

  return limitations.size === 0
    ? { collector: "pm2", status: "ok", facts }
    : { collector: "pm2", status: "partial", reason: [...limitations].join(" "), facts };
}

function stableListeners(
  pid: number, before: ReadonlyMap<number, TcpEndpoint[]>, after: ReadonlyMap<number, TcpEndpoint[]>,
): TcpEndpoint[] {
  const keys = new Set((before.get(pid) ?? []).map(endpointKey));
  return (after.get(pid) ?? []).filter((endpoint) => keys.has(endpointKey(endpoint)));
}

function skipped(reason: string): Pm2Result {
  return { collector: "pm2", status: "skipped", reason, facts: [] };
}

async function processSnapshot(pids: readonly number[], run: CommandRunner): Promise<Map<number, Task> | undefined> {
  const result = await run("ps", [
    "-p", pids.join(","), "-o", "pid=,ppid=,euid=,stat=,lstart=,comm=",
  ]);
  if (!result.ok || result.stderr.trim()) return undefined;

  const tasks = new Map<number, Task>();
  const selected = new Set(pids);
  for (const line of result.stdout.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S.*)$/u.exec(line.trimEnd());
    if (!row) continue;
    const [, pid, ppid, uid, state, started, comm] = row;
    if (!selected.has(Number(pid))) continue;
    tasks.set(Number(pid), { ppid: Number(ppid), uid: Number(uid), state, started, comm });
  }
  return tasks;
}

function isLiveOwnedTask(task: Task | undefined, uid: number): task is Task {
  return task !== undefined && task.uid === uid && !/^[ZXx]/u.test(task.state);
}

function sameTask(before: Task, after: Task): boolean {
  return before.ppid === after.ppid && before.uid === after.uid
    && before.started === after.started && before.comm === after.comm;
}

function listenerOwnership(facts: readonly TcpListener[]): {
  byOwner: Map<number, TcpEndpoint[]>;
  ambiguousOwners: Set<number>;
} {
  const byEndpoint = new Map<string, { endpoint: TcpEndpoint; owners: Set<number | undefined> }>();
  for (const { endpoint, pid } of facts) {
    const key = `${endpoint.address}\0${endpoint.port}`;
    let group = byEndpoint.get(key);
    if (!group) {
      group = { endpoint, owners: new Set() };
      byEndpoint.set(key, group);
    }
    group.owners.add(pid);
  }

  const byOwner = new Map<number, TcpEndpoint[]>();
  const ambiguousOwners = new Set<number>();
  for (const { endpoint, owners } of byEndpoint.values()) {
    if (owners.size > 1) {
      for (const pid of owners) if (pid !== undefined) ambiguousOwners.add(pid);
      continue;
    }
    const [pid] = owners;
    if (pid === undefined) continue;
    const endpoints = byOwner.get(pid) ?? [];
    endpoints.push(endpoint);
    byOwner.set(pid, endpoints);
  }
  return { byOwner, ambiguousOwners };
}
