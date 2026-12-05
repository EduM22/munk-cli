import * as esbuild from "esbuild";
import { denoPlugin } from "@deno/esbuild-plugin";
import { parse } from "@std/toml";
import { dirname, extname, join, relative, resolve } from "@std/path";

const VERSION = "v0.10.0";

function printHelp() {
  console.log(
    `munk ${VERSION} - CLI for munk FaaS service (https://github.com/EduM22/munk-runner/)

Usage:
  munk <command> [options]

Commands:
  deploy <file|config.toml> Deploy a function to munk-runner
  bundle <file|config.toml> Bundle a function into ./munk.js locally
  list                      List all deployed functions
  delete <function-id>      Delete a deployed function
  logs [function-id]        View or stream execution logs (function-id optional with -f)
  health                    Check server health status and version

Options:
  --t, --token <token>      Admin authentication token (or MUNK_TOKEN env)
  --h, --host <domain>      Munk server host URL (default: https://admin.ecma.run or MUNK_HOST env)
  -n, --name <name>         Function name (deploy only)
  --env-file <file>         Path to .env file for function environment variables (deploy only)
  --static <dir>            Directory of static files to bundle as 'munk:static' (deploy, bundle)
  --cpu-limit <limit>       CPU limit for execution (deploy only, default: 50ms)
  --wall-limit <limit>      Wall time limit for execution (deploy only, default: 10s)
  -f, --follow              Stream real-time logs via SSE (logs only)
  -l, --limit <number>      Max number of historical logs to fetch (logs only, default: 100)
  -h, --help                Show help information
  -v, --version             Show CLI version

Configuration:
  Token and host are resolved in order: CLI flags > TOML config > env vars > defaults.
  list, delete, logs, and health automatically read ./munk.toml if present.
`,
  );
}

export interface ParsedArgs {
  positionals: string[];
  token?: string;
  host?: string;
  name?: string;
  envFile?: string;
  staticDir?: string;
  cpuLimit?: string;
  wallLimit?: string;
  limit?: string;
  follow: boolean;
  help: boolean;
  version: boolean;
}

type ValueOptionKey =
  | "token"
  | "host"
  | "name"
  | "envFile"
  | "staticDir"
  | "cpuLimit"
  | "wallLimit"
  | "limit";

type BooleanOptionKey = "follow" | "help" | "version";

const VALUE_FLAGS: Record<string, ValueOptionKey> = {
  "--t": "token",
  "--token": "token",
  "--h": "host",
  "--host": "host",
  "--domain": "host",
  "-n": "name",
  "--name": "name",
  "--env-file": "envFile",
  "--static": "staticDir",
  "--cpu-limit": "cpuLimit",
  "--wall-limit": "wallLimit",
  "-l": "limit",
  "--limit": "limit",
};

const BOOLEAN_FLAGS: Record<string, BooleanOptionKey> = {
  "-f": "follow",
  "--follow": "follow",
  "-h": "help",
  "--help": "help",
  "-v": "version",
  "--version": "version",
};

function isKnownFlag(arg: string): boolean {
  const eqIdx = arg.indexOf("=");
  const name = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
  return name in VALUE_FLAGS || name in BOOLEAN_FLAGS;
}

export function parseCliArgs(args: string[]): ParsedArgs {
  const result: ParsedArgs = {
    positionals: [],
    follow: false,
    help: false,
    version: false,
  };

  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (afterDoubleDash) {
      result.positionals.push(arg);
      continue;
    }

    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (arg.startsWith("-") && arg.length > 1) {
      const eqIdx = arg.indexOf("=");
      const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
      const inlineValue = eqIdx !== -1 ? arg.slice(eqIdx + 1) : undefined;

      if (flagName in BOOLEAN_FLAGS) {
        if (inlineValue !== undefined) {
          throw new Error(`Option '${flagName}' does not accept a value.`);
        }
        result[BOOLEAN_FLAGS[flagName]] = true;
        continue;
      }

      if (flagName in VALUE_FLAGS) {
        const key = VALUE_FLAGS[flagName];
        if (inlineValue !== undefined) {
          if (inlineValue.length === 0) {
            throw new Error(`Missing value for option '${flagName}'.`);
          }
          result[key] = inlineValue;
        } else {
          const next = args[i + 1];
          if (next === undefined || isKnownFlag(next)) {
            throw new Error(`Missing value for option '${flagName}'.`);
          }
          result[key] = next;
          i++;
        }
        continue;
      }

      throw new Error(`Unknown option: '${flagName}'`);
    }

    result.positionals.push(arg);
  }

  return result;
}

function resolveToken(parsed: ParsedArgs, tomlToken?: string): string {
  const token = parsed.token ??
    tomlToken ??
    Deno.env.get("MUNK_TOKEN") ??
    Deno.env.get("MUNK_AUTH_HEADER_VALUE");

  if (!token) {
    console.error(
      "Error: Missing authentication token. Provide via '--token <token>', 'token' in munk.toml, or MUNK_TOKEN env var.",
    );
    Deno.exit(1);
  }
  return token;
}

function resolveDomain(parsed: ParsedArgs, tomlDomain?: string): string {
  const domain = parsed.host ??
    tomlDomain ??
    Deno.env.get("MUNK_HOST") ??
    Deno.env.get("MUNK_DOMAIN") ??
    "https://admin.ecma.run";

  return domainCheck(domain);
}

interface TomlAppConfig {
  path?: string;
  domain?: string;
  token?: string;
  name?: string;
  env?: string;
  static?: string;
  cpu?: string;
  wall?: string;
}

interface TomlConfig {
  app?: TomlAppConfig;
}

async function loadDefaultTomlApp(): Promise<TomlAppConfig> {
  try {
    const text = await Deno.readTextFile("munk.toml");
    const obj = parse(text) as TomlConfig;
    return obj.app ?? {};
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return {};
    }
    throw new Error(
      `Failed to read 'munk.toml': ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function handleDeploy(parsed: ParsedArgs) {
  const target = parsed.positionals[0];
  if (!target) {
    console.error(
      "Usage: munk deploy <entry-point-file|config.toml> [options]",
    );
    Deno.exit(1);
  }

  let code = "";
  let domain = "";
  let token = "";
  let envArr: Array<Record<string, string>> = [];
  let cpu = "50ms";
  let wall = "10s";
  let name: string | undefined = parsed.name;

  if (target.endsWith(".toml")) {
    const text = await Deno.readTextFile(target);
    const obj = parse(text) as TomlConfig;
    const dirPath = dirname(target);
    const app = obj.app ?? {};

    token = resolveToken(parsed, app.token);
    domain = resolveDomain(parsed, app.domain);
    cpu = parsed.cpuLimit ?? app.cpu ?? "50ms";
    wall = parsed.wallLimit ?? app.wall ?? "10s";
    name = name ?? app.name;

    const appPath = app.path;
    if (!appPath) {
      console.error(
        `Error: 'path' field is required in [app] section of ${target}`,
      );
      Deno.exit(1);
    }
    const scriptPath = resolve(dirPath, appPath);
    const staticDir = parsed.staticDir
      ? resolve(parsed.staticDir)
      : app.static
      ? resolve(dirPath, app.static)
      : undefined;
    code = await bundle(scriptPath, { staticDir });

    if (parsed.envFile) {
      envArr = await loadEnvFile(parsed.envFile);
    } else if (app.env) {
      const envPath = resolve(dirPath, app.env);
      envArr = await loadEnvFile(envPath);
    }
  } else {
    token = resolveToken(parsed);
    domain = resolveDomain(parsed);
    cpu = parsed.cpuLimit ?? "50ms";
    wall = parsed.wallLimit ?? "10s";

    const staticDir = parsed.staticDir ? resolve(parsed.staticDir) : undefined;
    code = await bundle(target, { staticDir });

    if (parsed.envFile) {
      envArr = await loadEnvFile(parsed.envFile);
    }
  }

  await upload(code, domain, token, envArr, cpu, wall, name);
}

async function handleBundle(parsed: ParsedArgs) {
  const target = parsed.positionals[0];
  if (!target) {
    console.error(
      "Usage: munk bundle <entry-point-file|config.toml> [--static <dir>]",
    );
    Deno.exit(1);
  }

  let scriptPath = target;
  let staticDir = parsed.staticDir ? resolve(parsed.staticDir) : undefined;

  if (target.endsWith(".toml")) {
    const text = await Deno.readTextFile(target);
    const obj = parse(text) as TomlConfig;
    const dirPath = dirname(target);
    const appPath = obj.app?.path;
    if (!appPath) {
      console.error(
        `Error: 'path' field is required in [app] section of ${target}`,
      );
      Deno.exit(1);
    }
    scriptPath = resolve(dirPath, appPath);
    if (!staticDir && obj.app?.static) {
      staticDir = resolve(dirPath, obj.app.static);
    }
  }

  const code = await bundle(scriptPath, { staticDir });
  await Deno.writeFile("munk.js", new TextEncoder().encode(code));
  console.log("✅ Successfully bundled output to 'munk.js'");
}

async function handleList(parsed: ParsedArgs) {
  const app = await loadDefaultTomlApp();
  const token = resolveToken(parsed, app.token);
  const domain = resolveDomain(parsed, app.domain);

  const link = `${domain}/api/functions`;
  const response = await fetch(link, {
    method: "GET",
    headers: {
      "munk-auth": token,
    },
  });

  if (!response.ok) {
    console.error(
      `Could not list functions | status: ${response.status} ${response.statusText}`,
    );
    console.error(await response.text());
    Deno.exit(1);
  }

  const data = await response.json();
  const functions = data.functions || [];

  if (functions.length === 0) {
    console.log("No functions found.");
    return;
  }

  console.log(`📋 Deployed Functions (${functions.length}):`);
  console.log("--------------------------------------------------");
  for (const fn of functions) {
    const nameStr = fn.name ? ` | Name: ${fn.name}` : "";
    const createdStr = fn.created_at ? ` | Created: ${fn.created_at}` : "";
    const wallLimit = fn.limits?.walltime ?? "N/A";
    const cpuLimit = fn.limits?.cputime ?? "N/A";
    console.log(
      `• ID: ${fn.id}${nameStr}${createdStr} (Limits: CPU ${cpuLimit}, Wall ${wallLimit})`,
    );
  }
}

async function handleDelete(parsed: ParsedArgs) {
  const functionId = parsed.positionals[0];
  if (!functionId) {
    console.error("Usage: munk delete <function-id> [options]");
    Deno.exit(1);
  }

  const app = await loadDefaultTomlApp();
  const token = resolveToken(parsed, app.token);
  const domain = resolveDomain(parsed, app.domain);

  const link = `${domain}/api/functions/${encodeURIComponent(functionId)}`;
  const response = await fetch(link, {
    method: "DELETE",
    headers: {
      "munk-auth": token,
    },
  });

  if (!response.ok && response.status !== 204) {
    console.error(
      `Could not delete function | status: ${response.status} ${response.statusText}`,
    );
    console.error(await response.text());
    Deno.exit(1);
  }

  console.log(`🗑️ Successfully deleted function '${functionId}'`);
}

async function handleLogs(parsed: ParsedArgs) {
  const app = await loadDefaultTomlApp();
  const token = resolveToken(parsed, app.token);
  const domain = resolveDomain(parsed, app.domain);
  const functionId = parsed.positionals[0];

  if (parsed.follow) {
    await streamLogs(domain, token, functionId);
  } else {
    if (!functionId) {
      console.error(
        "Usage: munk logs <function-id> [--follow / -f] [--limit <n>] [options]",
      );
      Deno.exit(1);
    }
    const limit = parsed.limit ?? "100";
    if (!/^\d+$/.test(limit) || Number(limit) <= 0) {
      console.error(
        `Error: Invalid --limit value '${limit}'. Expected a positive integer.`,
      );
      Deno.exit(1);
    }
    await getLogs(domain, token, functionId, limit);
  }
}

async function getLogs(
  domain: string,
  token: string,
  functionId: string,
  limit: string,
) {
  const link = `${domain}/api/logs?id=${encodeURIComponent(functionId)}&limit=${
    encodeURIComponent(limit)
  }`;
  const response = await fetch(link, {
    method: "GET",
    headers: {
      "munk-auth": token,
      "munk-function-id": functionId,
    },
  });

  if (!response.ok) {
    console.error(
      `Could not fetch logs | status: ${response.status} ${response.statusText}`,
    );
    console.error(await response.text());
    Deno.exit(1);
  }

  const data = await response.json();
  const logs = data.logs || [];

  if (logs.length === 0) {
    console.log(`No logs found for function '${functionId}'.`);
    return;
  }

  console.log(
    `📜 Execution Logs for function '${functionId}' (${logs.length}):`,
  );
  console.log("--------------------------------------------------");
  for (const log of logs) {
    const prefix = log.is_error ? "❌ [ERROR]" : "ℹ️ [INFO]";
    const timeStr = log.created_at ?? "";
    console.log(`${timeStr} ${prefix} ${log.message}`);
  }
}

async function streamLogs(domain: string, token: string, functionId?: string) {
  const link = `${domain}/api/logs/stream`;
  const response = await fetch(link, {
    method: "GET",
    headers: {
      "munk-auth": token,
      "Authorization": `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    console.error(
      `Could not stream logs | status: ${response.status} ${response.statusText}`,
    );
    console.error(await response.text());
    Deno.exit(1);
  }

  if (!response.body) {
    console.error("Error: Response body is empty.");
    Deno.exit(1);
  }

  const targetStr = functionId
    ? `for function '${functionId}'`
    : "for all functions";
  console.log(
    `📡 Streaming real-time logs ${targetStr}... (Press Ctrl+C to stop)`,
  );
  console.log("--------------------------------------------------");

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += value;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (line.startsWith("data:")) {
        const dataStr = line.slice(5).trim();
        if (!dataStr) continue;

        try {
          const log = JSON.parse(dataStr);
          const logFnId = log.function_id ?? log.functionId;
          if (functionId && logFnId && logFnId !== functionId) {
            continue;
          }

          const prefix = log.is_error ? "❌ [ERROR]" : "ℹ️ [INFO]";
          const timeStr = log.created_at ?? new Date().toISOString();
          const fnIdStr = !functionId && logFnId ? `[${logFnId}] ` : "";
          console.log(`${timeStr} ${prefix} ${fnIdStr}${log.message}`);
        } catch {
          console.log(dataStr);
        }
      }
    }
  }
}

async function handleHealth(parsed: ParsedArgs) {
  const app = await loadDefaultTomlApp();
  const domain = resolveDomain(parsed, app.domain);
  const link = `${domain}/health`;

  const response = await fetch(link, {
    method: "GET",
  });

  if (!response.ok) {
    console.error(
      `Health check failed | status: ${response.status} ${response.statusText}`,
    );
    console.error(await response.text());
    Deno.exit(1);
  }

  const data = await response.json();
  console.log(`🟢 Runner Status: ${data.status || "ok"}`);
  if (data.version) console.log(`📦 Version: ${data.version}`);
  const uptimeVal = data.uptime_secs ?? data.uptime;
  if (uptimeVal !== undefined) {
    const secs = Number(uptimeVal);
    if (!isNaN(secs)) {
      console.log(`⏱️ Uptime: ${formatUptime(secs)}`);
    }
  }
}

export function formatUptime(seconds: number): string {
  if (seconds < 60) {
    return `${seconds}s`;
  }

  const totalSecs = Math.floor(seconds);
  const days = Math.floor(totalSecs / 86400);
  const hours = Math.floor((totalSecs % 86400) / 3600);
  const minutes = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (secs > 0) parts.push(`${secs}s`);

  return parts.join(" ");
}

export interface BundleOptions {
  staticDir?: string;
}

export interface StaticMimeInfo {
  contentType: string;
  isText: boolean;
}

const MIME_TYPES: Record<string, StaticMimeInfo> = {
  ".html": { contentType: "text/html; charset=utf-8", isText: true },
  ".htm": { contentType: "text/html; charset=utf-8", isText: true },
  ".css": { contentType: "text/css; charset=utf-8", isText: true },
  ".js": { contentType: "application/javascript; charset=utf-8", isText: true },
  ".mjs": {
    contentType: "application/javascript; charset=utf-8",
    isText: true,
  },
  ".json": { contentType: "application/json; charset=utf-8", isText: true },
  ".map": { contentType: "application/json; charset=utf-8", isText: true },
  ".svg": { contentType: "image/svg+xml; charset=utf-8", isText: true },
  ".txt": { contentType: "text/plain; charset=utf-8", isText: true },
  ".xml": { contentType: "application/xml; charset=utf-8", isText: true },
  ".md": { contentType: "text/markdown; charset=utf-8", isText: true },
  ".csv": { contentType: "text/csv; charset=utf-8", isText: true },
  ".toml": { contentType: "application/toml; charset=utf-8", isText: true },
  ".yaml": { contentType: "application/yaml; charset=utf-8", isText: true },
  ".yml": { contentType: "application/yaml; charset=utf-8", isText: true },
  ".png": { contentType: "image/png", isText: false },
  ".jpg": { contentType: "image/jpeg", isText: false },
  ".jpeg": { contentType: "image/jpeg", isText: false },
  ".gif": { contentType: "image/gif", isText: false },
  ".webp": { contentType: "image/webp", isText: false },
  ".avif": { contentType: "image/avif", isText: false },
  ".ico": { contentType: "image/x-icon", isText: false },
  ".woff": { contentType: "font/woff", isText: false },
  ".woff2": { contentType: "font/woff2", isText: false },
  ".ttf": { contentType: "font/ttf", isText: false },
  ".otf": { contentType: "font/otf", isText: false },
  ".pdf": { contentType: "application/pdf", isText: false },
  ".wasm": { contentType: "application/wasm", isText: false },
  ".mp3": { contentType: "audio/mpeg", isText: false },
  ".mp4": { contentType: "video/mp4", isText: false },
  ".webm": { contentType: "video/webm", isText: false },
  ".zip": { contentType: "application/zip", isText: false },
};

export function getStaticMimeInfo(filePath: string): StaticMimeInfo {
  const ext = extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? {
    contentType: "application/octet-stream",
    isText: false,
  };
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function assertValidStaticDir(dir: string): Promise<void> {
  let stat: Deno.FileInfo;
  try {
    stat = await Deno.stat(dir);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(`Static directory not found: '${dir}'`);
    }
    throw new Error(
      `Failed to access static directory '${dir}': ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!stat.isDirectory) {
    throw new Error(`Static path is not a directory: '${dir}'`);
  }
}

async function collectStaticFiles(rootDir: string): Promise<string[]> {
  const files: string[] = [];

  async function walk(currentDir: string): Promise<void> {
    for await (const entry of Deno.readDir(currentDir)) {
      if (entry.name === ".DS_Store") continue;
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory) {
        await walk(fullPath);
      } else if (entry.isFile) {
        files.push(fullPath);
      }
    }
  }

  await walk(rootDir);
  files.sort();
  return files;
}

function createRawAssetsPlugin(): esbuild.Plugin {
  return {
    name: "munk-raw-assets",
    setup(build) {
      build.onLoad({ filter: /.*/, namespace: "file" }, async (args) => {
        if (args.with.type === "text") {
          return {
            contents: await Deno.readTextFile(args.path),
            loader: "text",
          };
        }
        if (args.with.type === "bytes") {
          return {
            contents: await Deno.readFile(args.path),
            loader: "binary",
          };
        }
        return null;
      });
    },
  };
}

function createStaticDirPlugin(staticDir?: string): esbuild.Plugin {
  return {
    name: "munk-static-dir",
    setup(build) {
      build.onResolve({ filter: /^munk:static$/ }, () => ({
        path: "munk:static",
        namespace: "munk-static",
      }));

      build.onLoad({ filter: /.*/, namespace: "munk-static" }, async () => {
        if (!staticDir) {
          return {
            errors: [{
              text:
                "Cannot import 'munk:static': no static directory configured. Pass '--static <dir>' or set 'static' in [app] of munk.toml.",
            }],
          };
        }

        const files = await collectStaticFiles(staticDir);
        const decoder = new TextDecoder("utf-8", { fatal: true });
        const entries: string[] = [];
        let hasBinary = false;

        for (const fullPath of files) {
          const urlPath = "/" +
            relative(staticDir, fullPath).replaceAll("\\", "/");
          const mime = getStaticMimeInfo(fullPath);
          const raw = await Deno.readFile(fullPath);

          let contentExpr: string;
          if (mime.isText) {
            try {
              const text = decoder.decode(raw);
              contentExpr = JSON.stringify(text);
            } catch {
              hasBinary = true;
              contentExpr = `__b64(${JSON.stringify(encodeBase64(raw))})`;
            }
          } else {
            hasBinary = true;
            contentExpr = `__b64(${JSON.stringify(encodeBase64(raw))})`;
          }

          entries.push(
            `  ${
              JSON.stringify(urlPath)
            }: { content: ${contentExpr}, contentType: ${
              JSON.stringify(mime.contentType)
            }, size: ${raw.byteLength} },`,
          );
        }

        const b64Helper = hasBinary
          ? `const __b64Chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const __b64Lookup = new Uint8Array(128);
for (let i = 0; i < __b64Chars.length; i++) __b64Lookup[__b64Chars.charCodeAt(i)] = i;
function __b64(s) {
  const len = s.length;
  let pad = 0;
  if (len >= 2 && s[len - 2] === "=") pad = 2;
  else if (len >= 1 && s[len - 1] === "=") pad = 1;
  const out = new Uint8Array(((len * 3) >> 2) - pad);
  let p = 0;
  for (let i = 0; i < len; i += 4) {
    const a = __b64Lookup[s.charCodeAt(i)];
    const b = __b64Lookup[s.charCodeAt(i + 1)];
    const c = __b64Lookup[s.charCodeAt(i + 2)];
    const d = __b64Lookup[s.charCodeAt(i + 3)];
    out[p++] = (a << 2) | (b >> 4);
    if (p < out.length) out[p++] = ((b & 15) << 4) | (c >> 2);
    if (p < out.length) out[p++] = ((c & 3) << 6) | d;
  }
  return out;
}
`
          : "";

        const contents = `${b64Helper}export const assets = {
${entries.join("\n")}
};

export function serveStatic(req) {
  let method = "GET";
  let rawPath;
  if (typeof req === "string") {
    rawPath = req.startsWith("http://") || req.startsWith("https://")
      ? new URL(req).pathname
      : req.split("?")[0];
  } else {
    method = req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") return null;
    rawPath = new URL(req.url).pathname;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (!pathname.startsWith("/")) pathname = "/" + pathname;
  const has = Object.prototype.hasOwnProperty;
  let asset = has.call(assets, pathname) ? assets[pathname] : undefined;
  if (!asset) {
    const indexPath = pathname.endsWith("/")
      ? pathname + "index.html"
      : pathname + "/index.html";
    if (has.call(assets, indexPath)) {
      asset = assets[indexPath];
    }
  }
  if (!asset) return null;
  return new Response(method === "HEAD" ? null : asset.content, {
    status: 200,
    headers: { "content-type": asset.contentType },
  });
}

export default assets;
`;

        return { contents, loader: "js" };
      });
    },
  };
}

export async function bundle(
  file: string,
  options: BundleOptions = {},
): Promise<string> {
  if (options.staticDir) {
    await assertValidStaticDir(options.staticDir);
  }

  try {
    const result = await esbuild.build({
      entryPoints: [file],
      bundle: true,
      minify: true,
      write: false,
      format: "esm",
      target: "es2022",
      plugins: [
        createStaticDirPlugin(options.staticDir),
        createRawAssetsPlugin(),
        denoPlugin(),
      ],
    });

    if (result.errors.length > 0) {
      console.error("Errors from bundle:");
      result.errors.forEach((error) => console.error(error));
      throw new Error("Bundling failed.");
    }

    if (result.warnings.length > 0) {
      console.warn("Warnings from bundle:");
      result.warnings.forEach((warning) => console.warn(warning));
    }

    if (result.outputFiles[0]) {
      return result.outputFiles[0].text;
    }

    throw new Error("No output file generated by esbuild");
  } finally {
    await esbuild.stop();
  }
}

async function upload(
  code: string,
  domain: string,
  token: string,
  envs: Array<Record<string, string>>,
  cpu: string,
  wall: string,
  name?: string,
) {
  const link = `${domain}/api/functions`;
  const bodyPayload: Record<string, unknown> = {
    code,
    envs,
    limits: {
      walltime: wall,
      cputime: cpu,
    },
  };

  if (name) {
    bodyPayload.name = name;
  }

  const response = await fetch(link, {
    method: "POST",
    headers: {
      "munk-auth": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(bodyPayload),
  });

  if (!response.ok) {
    console.error(
      `Could not upload the code | status: ${response.status}, ${response.statusText}, ${await response
        .text()}`,
    );
    Deno.exit(1);
  }

  const functionId = response.headers.get("munk-function-id");

  console.log(
    `👋 New function created with id: ${functionId}${
      name ? ` (name: ${name})` : ""
    }`,
  );
  console.log(
    `🚀 Call it by setting the header 'munk-function-id': '${functionId}' in your call to ${domain}`,
  );
}

export function domainCheck(domain: string): string {
  if (!domain.startsWith("http://") && !domain.startsWith("https://")) {
    domain = `https://${domain}`;
  }

  return domain.replace(/\/+$/, "");
}

export function parseEnvContent(data: string): Array<Record<string, string>> {
  const lines = data.split(/\r?\n/);
  const result: Array<Record<string, string>> = [];

  for (const line of lines) {
    let trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("export ")) {
      trimmed = trimmed.slice(7).trim();
    }

    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;

    const key = trimmed.slice(0, eqIdx).trim();
    if (!key) continue;

    let value = trimmed.slice(eqIdx + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      const escapes: Record<string, string> = {
        n: "\n",
        r: "\r",
        t: "\t",
        '"': '"',
        "\\": "\\",
      };
      value = value
        .slice(1, -1)
        .replace(/\\([nrt"\\])/g, (_, ch: string) => escapes[ch]);
    } else if (
      value.length >= 2 &&
      value.startsWith("'") &&
      value.endsWith("'")
    ) {
      value = value.slice(1, -1);
    }

    result.push({ [key]: value });
  }

  return result;
}

async function loadEnvFile(
  path: string,
): Promise<Array<Record<string, string>>> {
  try {
    const data = await Deno.readTextFile(path);
    return parseEnvContent(data);
  } catch (error) {
    throw new Error(
      `Failed to read env file '${path}': ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

if (import.meta.main) {
  try {
    const parsed = parseCliArgs(Deno.args);

    if (parsed.help || (parsed.positionals.length === 0 && !parsed.version)) {
      printHelp();
      Deno.exit(0);
    }

    if (parsed.version) {
      console.log(`munk version: ${VERSION}`);
      Deno.exit(0);
    }

    const [command, ...restPositionals] = parsed.positionals;
    const cmdArgs: ParsedArgs = {
      ...parsed,
      positionals: restPositionals,
    };

    switch (command) {
      case "help":
        printHelp();
        break;
      case "version":
        console.log(`munk version: ${VERSION}`);
        break;
      case "deploy":
        await handleDeploy(cmdArgs);
        break;
      case "bundle":
        await handleBundle(cmdArgs);
        break;
      case "list":
        await handleList(cmdArgs);
        break;
      case "delete":
        await handleDelete(cmdArgs);
        break;
      case "logs":
        await handleLogs(cmdArgs);
        break;
      case "health":
        await handleHealth(cmdArgs);
        break;
      default:
        console.error(`Unknown command: '${command}'`);
        printHelp();
        Deno.exit(1);
    }
  } catch (ex) {
    console.error(ex instanceof Error ? ex.message : ex);
    Deno.exit(1);
  }
}
