import { constants } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { join } from "node:path";

export interface PidFile {
  pid: number;
  revision: string;
}

const maxPidBytes = 64;
const maxDirectoryEntries = 256;
const maxAppFiles = 128;

export async function readPidFile(path: string, uid: number): Promise<PidFile | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat({ bigint: true });
      if (!info.isFile() || info.uid !== BigInt(uid) || info.size > maxPidBytes) return undefined;

      const bytes = Buffer.alloc(maxPidBytes + 1);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      if (size > maxPidBytes) return undefined;

      const text = bytes.toString("utf8", 0, size).trim();
      if (!/^\d+$/u.test(text)) return undefined;
      const pid = Number(text);
      if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return undefined;
      return {
        pid,
        revision: `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`,
      };
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

export async function isOwnedDirectory(path: string, uid: number): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && info.uid === uid;
  } catch {
    return false;
  }
}

export async function listAppPidFiles(directory: string): Promise<{
  files: { name: string; path: string }[];
  incomplete: boolean;
}> {
  const files: { name: string; path: string }[] = [];
  let incomplete = false;
  let entriesRead = 0;

  for await (const entry of await opendir(directory)) {
    if (++entriesRead > maxDirectoryEntries) {
      incomplete = true;
      break;
    }
    if (!entry.name.endsWith(".pid")) continue;

    // PM2 normalizes the app name in its default <name>-<id>.pid filename.
    const match = /^([A-Za-z0-9.-]{1,240})-\d+\.pid$/u.exec(entry.name);
    if (!match || !entry.isFile()) {
      incomplete = true;
      continue;
    }
    if (files.length >= maxAppFiles) {
      incomplete = true;
      break;
    }
    files.push({ name: match[1], path: join(directory, entry.name) });
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  return { files, incomplete };
}

export function samePidFile(before: PidFile, after: PidFile | undefined): boolean {
  return after !== undefined && before.pid === after.pid && before.revision === after.revision;
}
