import { constants } from "node:fs";
import { open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runCommand, type CommandRunner } from "./command-runner.js";
import { parseNginxSyntax, type NginxDirective } from "./nginx-syntax.js";

type Scope = "main" | "http" | "server" | "location" | "upstream";
type Config = { directives: NginxDirective[]; limitations: Set<string> };

const maxFiles = 128;
const maxIncludes = 128;
const maxIncludeDepth = 12;
const maxFileBytes = 256 * 1024;
const maxConfigBytes = 2 * 1024 * 1024;
const maxDirectoryEntries = 2048;
const certbotNginxOptions = "/etc/letsencrypt/options-ssl-nginx.conf";
const tlsOnlyDirectives = new Set([
  "ssl_session_cache", "ssl_session_timeout", "ssl_session_tickets",
  "ssl_protocols", "ssl_prefer_server_ciphers", "ssl_ciphers",
]);

class ConfigLimit extends Error {}

export async function discoverNginxConfig(configDir?: string, run: CommandRunner = runCommand): Promise<Config> {
  if (configDir !== undefined) return loadNginxConfig(configDir);

  const result = await run("/usr/sbin/nginx", ["-T", "-e", "stderr"]);
  if (result.ok) {
    const snapshot = parseDump(result.stdout);
    if (snapshot) return loadNginxConfig(dirname(snapshot.main), snapshot);
  }

  const fallback = await loadNginxConfig("/etc/nginx");
  if (result.ok || (result.reason !== "not-found" && result.reason !== "permission-denied")) {
    fallback.limitations.add("Nginx could not provide a validated configuration dump. The on-disk reader was used.");
  } else if (fallback.limitations.size) {
    fallback.limitations.add(result.reason === "permission-denied"
      ? "Permission denied while asking Nginx to read its configuration."
      : "The system Nginx binary was unavailable.");
  }
  return fallback;
}

interface ConfigDump {
  main: string;
  files: Map<string, string>;
}

function parseDump(stdout: string): ConfigDump | undefined {
  const matches = [...stdout.matchAll(/^# configuration file (\/[^\r\n]+):\r?\n/gmu)];
  if (!matches.length || matches[0].index !== 0 || matches.length > maxFiles) return undefined;
  const files = new Map<string, string>();
  for (const [index, match] of matches.entries()) {
    const path = resolve(match[1]);
    if (files.has(path)) return undefined;
    files.set(path, stdout.slice(match.index + match[0].length, matches[index + 1]?.index));
  }
  return { main: resolve(matches[0][1]), files };
}

export async function loadNginxConfig(
  configDir: string, dump?: ConfigDump, certbotOptionsPath = certbotNginxOptions,
): Promise<Config> {
  const limitations = new Set<string>();
  const root = resolve(configDir);
  let realRoot: string;
  let fileCount = 0;
  let includeCount = 0;
  let remainingBytes = maxConfigBytes;
  let entriesRead = 0;

  try {
    if (!dump) realRoot = await realpath(root);
    const directives = await loadFile(dump?.main ?? join(root, "nginx.conf"), "main", []);
    return { directives, limitations };
  } catch (error) {
    limitations.add(describeError(error, "root config"));
    return { directives: [], limitations };
  }

  async function loadFile(
    path: string, scope: Scope, ancestors: readonly string[], tlsOnly = false,
  ): Promise<NginxDirective[]> {
    if (++fileCount > maxFiles || ancestors.length > maxIncludeDepth) {
      throw new ConfigLimit("Nginx configuration file or include depth limit reached.");
    }
    const canonicalPath = dump ? path : tlsOnly ? await realpath(path) : await resolveInsideRoot(path);
    if (tlsOnly && canonicalPath !== path) {
      throw new ConfigLimit("The Certbot TLS options file resolves through a symlink and was skipped.");
    }
    if (ancestors.includes(canonicalPath)) {
      throw new ConfigLimit("An Nginx include cycle was detected.");
    }

    const limit = Math.min(maxFileBytes, remainingBytes);
    if (limit === 0) {
      throw new ConfigLimit("Nginx configuration size limit reached.");
    }
    const dumped = dump?.files.get(canonicalPath);
    if (dump && dumped === undefined) throw new ConfigLimit("An included file was missing from the Nginx dump.");
    const content = dumped ?? (await readBoundedFile(canonicalPath, limit)).toString("utf8");
    const bytes = Buffer.byteLength(content);
    if (bytes > limit) throw new ConfigLimit("Nginx configuration size limit reached.");
    remainingBytes -= bytes;
    const sourcePath = path.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "?");
    const nodes = parseNginxSyntax(content, sourcePath);
    if (tlsOnly) {
      if (nodes.some(({ name, args, children }) => children || !args.length || !tlsOnlyDirectives.has(name))) {
        throw new ConfigLimit("The Certbot options file contains directives outside the supported TLS settings.");
      }
      return [];
    }
    return expandIncludes(nodes, scope, [...ancestors, canonicalPath]);
  }

  async function expandIncludes(
    nodes: readonly NginxDirective[],
    scope: Scope,
    ancestors: readonly string[],
  ): Promise<NginxDirective[]> {
    const expanded: NginxDirective[] = [];
    for (const node of nodes) {
      if (node.name !== "include") {
        const childScope = routingScope(scope, node);
        if (childScope && node.children) {
          const children = await expandIncludes(node.children, childScope, ancestors);
          expanded.push({ ...node, children });
        } else {
          expanded.push(node);
        }
        continue;
      }

      try {
        if (++includeCount > maxIncludes) throw new ConfigLimit("Nginx include count limit reached.");
        if (node.children || node.args.length !== 1) {
          throw new ConfigLimit("An unsupported Nginx include was skipped.");
        }
        // Permit only the explicit Certbot options path. Check its contents before
        // removing the include from the routing tree, and never follow its includes.
        const tlsOnly = !dump && (scope === "http" || scope === "server") && node.args[0] === certbotOptionsPath;
        const paths = tlsOnly ? [certbotOptionsPath] : await includePaths(node.args[0]);
        for (const path of paths) {
          try {
            for (const included of await loadFile(path, scope, ancestors, tlsOnly)) {
              expanded.push(included);
            }
          } catch (error) {
            limitations.add(`${describeError(error, "included config")} (${node.source.file}:${node.source.line})`);
            // Keep a marker in the affected context so its route cannot be assumed complete.
            expanded.push(node);
          }
        }
      } catch (error) {
        limitations.add(`${describeError(error, "include")} (${node.source.file}:${node.source.line})`);
        expanded.push(node);
      }
    }
    return expanded;
  }

  async function includePaths(pattern: string): Promise<string[]> {
    if (!pattern || /[\u0000-\u001f\u007f\[\]$\\]/u.test(pattern)) {
      throw new ConfigLimit("An unsupported Nginx include pattern was skipped.");
    }
    // Relative includes are relative to the main configuration directory.
    const path = resolve(root, pattern);
    if (!dump && !isWithin(root, path)) {
      throw new ConfigLimit("An Nginx include outside the configuration directory was skipped.");
    }
    if (!/[*?]/u.test(path)) return [path];

    const dir = dirname(path);
    const name = basename(path);
    if (/[*?]/u.test(dir) || name.split("*").length > 2) {
      throw new ConfigLimit("An unsupported Nginx include pattern was skipped.");
    }
    const filenamePattern = new RegExp(
      "^" + name.split(/([*?])/u).map((part) => {
        if (part === "*") return ".*";
        if (part === "?") return ".";
        return part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      }).join("") + "$",
      "u",
    );

    if (dump) {
      return [...dump.files.keys()].filter((file) => dirname(file) === dir
        && (!basename(file).startsWith(".") || name.startsWith(".")) && filenamePattern.test(basename(file)));
    }
    const matches: string[] = [];
    const directory = await opendir(await resolveInsideRoot(dir));
    for await (const entry of directory) {
      if (++entriesRead > maxDirectoryEntries) {
        throw new ConfigLimit("Nginx include directory scan limit reached.");
      }
      if (entry.name.startsWith(".") && !name.startsWith(".")) continue;
      if (filenamePattern.test(entry.name)) matches.push(join(dir, entry.name));
    }
    return matches.sort();
  }

  async function resolveInsideRoot(path: string): Promise<string> {
    if (!isWithin(root, path)) {
      throw new ConfigLimit("An Nginx include outside the configuration directory was skipped.");
    }
    const canonical = await realpath(path);
    if (!isWithin(realRoot, canonical)) {
      throw new ConfigLimit("An Nginx symlink outside the configuration directory was skipped.");
    }
    return canonical;
  }
}

function routingScope(scope: Scope, node: NginxDirective): Scope | undefined {
  if (scope === "main" && node.name === "http") return "http";
  if (scope === "http" && node.name === "server") return "server";
  if (scope === "http" && node.name === "upstream") return "upstream";
  if (scope === "server" && node.name === "location" && node.args.length === 1 && node.args[0] === "/") {
    return "location";
  }
  return undefined;
}

function isWithin(root: string, path: string): boolean {
  const distance = relative(root, path);
  return distance !== ".." && !distance.startsWith(".." + sep) && !isAbsolute(distance);
}

async function readBoundedFile(path: string, limit: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new ConfigLimit("A non-regular Nginx configuration file was skipped.");
    if (info.size > limit) throw new ConfigLimit("Nginx configuration size limit reached.");

    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > limit) throw new ConfigLimit("Nginx configuration size limit reached.");
    return buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}

function describeError(error: unknown, context: string): string {
  if (error instanceof ConfigLimit) return error.message;
  if (error instanceof SyntaxError) return `Unrecognized syntax in an Nginx ${context}.`;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return `An Nginx ${context} is missing.`;
  if (code === "EACCES" || code === "EPERM") return `Permission denied while reading an Nginx ${context}.`;
  return `An Nginx ${context} could not be read.`;
}
