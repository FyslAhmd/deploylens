import { readFile } from "node:fs/promises";

export interface ProcTask {
  parent: number;
  uid: number;
  started: string;
  state: string;
}

export type ReadTask = (pid: number) => Promise<ProcTask | undefined>;

export async function readProcTask(pid: number): Promise<ProcTask | undefined> {
  try {
    const [stat, status] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8"),
      readFile(`/proc/${pid}/status`, "utf8"),
    ]);
    // The process name can contain spaces and parentheses.
    const end = stat.lastIndexOf(")");
    if (!stat.startsWith(`${pid} (`) || end < 0) return undefined;
    const [state, parent, ...fields] = stat.slice(end + 1).trim().split(/\s+/u);
    const started = fields[17];
    const uid = /^Uid:\s+\d+\s+(\d+)/mu.exec(status)?.[1];
    if (!uid || !/^[A-Zt]$/u.test(state) || !/^\d+$/u.test(parent) || !/^\d+$/u.test(started)) return undefined;
    return { state, parent: Number(parent), started, uid: Number(uid) };
  } catch {
    return undefined;
  }
}

export function taskSnapshot(read: ReadTask): ReadTask {
  const tasks = new Map<number, Promise<ProcTask | undefined>>();
  return async (pid) => {
    const cached = tasks.get(pid);
    if (cached) return cached;
    if (tasks.size >= 256) return undefined;
    const task = read(pid);
    tasks.set(pid, task);
    return task;
  };
}

type ProcessSample = { pid: number; task: ProcTask };

export async function findLineage(
  listenerPid: number, apps: ReadonlySet<number>, daemonPid: number, uid: number, read: ReadTask,
): Promise<ProcessSample[] | undefined> {
  const chain: ProcessSample[] = [];
  const seen = new Set<number>();
  let pid = listenerPid;
  while (pid > 1 && pid !== daemonPid && chain.length < 16 && !seen.has(pid)) {
    const task = await read(pid);
    if (!live(task, uid)) return undefined;
    chain.push({ pid, task });
    if (apps.has(pid)) {
      const daemon = await read(daemonPid);
      if (task.parent !== daemonPid || !live(daemon, uid)) return undefined;
      return [...chain, { pid: daemonPid, task: daemon }].reverse();
    }
    seen.add(pid);
    pid = task.parent;
  }
  return undefined;
}

export async function sameLineage(chain: readonly ProcessSample[], read: ReadTask): Promise<boolean> {
  for (const { pid, task } of chain) {
    const current = await read(pid);
    if (!live(current, task.uid) || current.parent !== task.parent || current.started !== task.started) return false;
  }
  return true;
}

function live(task: ProcTask | undefined, uid: number): task is ProcTask {
  return task !== undefined && task.uid === uid && !/^[ZXx]/u.test(task.state);
}
