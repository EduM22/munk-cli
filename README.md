# munk-cli

`munk` (`munk-cli`) is the command-line interface for the [munk FaaS service](https://github.com/EduM22/munk-runner/).

## Prerequisites

- [Deno](https://deno.com/) 2.x

## Installation

Install `munk` globally from the repository root:

```bash
deno install -g -n munk --allow-env --allow-read --allow-write --allow-run --allow-net -c deno.json -f ./src/main.ts
```

Verify the installation:

```bash
munk --version
```

## Quick Start

Create a function (e.g., `script.ts`):

```ts
Munk.serve((_req: Request) => {
  return new Response("Hello from munk!");
});
```

Deploy it:

```bash
munk deploy ./script.ts --token <token> --host http://localhost:3000 --name my-func
```

Invoke the deployed function using the `munk-function-id` header returned on deploy:

```bash
curl -H "munk-function-id: <function-id>" http://localhost:3000/
```

## Commands

### 1. Deploy

Bundle and deploy a function to a `munk-runner` instance using a `.toml` config file or an entry-point script:

```bash
# Deploy using a config file (e.g., munk.toml)
munk deploy ./munk.toml --token <token>

# Deploy a script directly with options
munk deploy ./script.ts \
  --token <token> \
  --host http://localhost:3000 \
  --name my-func \
  --env-file ./prod.env \
  --cpu-limit 50ms \
  --wall-limit 10s
```

### 2. Bundle

Bundle a script locally into `./munk.js` (in the current working directory) without uploading:

```bash
munk bundle ./munk.toml
# OR
munk bundle ./script.ts
```

### 3. List

List all active functions deployed on the runner:

```bash
munk list --token <token> --host http://localhost:3000
```

### 4. Delete

Delete a function by ID (and purge its logs):

```bash
munk delete <function-id> --token <token> --host http://localhost:3000
```

### 5. Logs

View execution log history or stream logs in real-time via SSE:

```bash
# View historical logs (default limit: 100)
munk logs <function-id> --limit 50 --token <token>

# Stream real-time logs for all functions (SSE)
munk logs --follow --token <token>

# Stream real-time logs for a specific function
munk logs <function-id> --follow --token <token>
```

### 6. Health

Check server status, version, and uptime:

```bash
munk health --host http://localhost:3000
```

---

## Options Reference

| Flag | Alias | Default | Commands | Description |
| --- | --- | --- | --- | --- |
| `--token <token>` | `--t` | — | `deploy`, `list`, `delete`, `logs` | Admin authentication token |
| `--host <url>` | `--h`, `--domain` | `https://admin.ecma.run` | All except `bundle` | Munk server host URL |
| `--name <name>` | `-n` | — | `deploy` | Optional function name |
| `--env-file <file>` | — | — | `deploy` | Path to a `.env` file for function environment variables |
| `--static <dir>` | — | — | `deploy`, `bundle` | Directory of static files to bundle as `munk:static` |
| `--cpu-limit <limit>` | — | `50ms` | `deploy` | CPU execution time limit |
| `--wall-limit <limit>` | — | `10s` | `deploy` | Wall-clock execution time limit |
| `--follow` | `-f` | `false` | `logs` | Stream real-time logs via SSE |
| `--limit <number>` | `-l` | `100` | `logs` | Max number of historical logs to fetch |
| `--help` | `-h` | — | Global | Show help information |
| `--version` | `-v` | — | Global | Show CLI version |

> **Tip:** Prefer `--host` over `--h` — a single dash (`-h`) triggers `--help`.

---

## Authentication & Configuration

Values are resolved in the following precedence order (highest to lowest):

1. **CLI flags** (`--token`, `--host`, etc.)
2. **TOML config** (`token`, `domain`, etc.)
   - `deploy` and `bundle` read the `.toml` file passed as their argument.
   - `list`, `delete`, `logs`, and `health` automatically read `./munk.toml` in the current working directory if present.
3. **Environment variables** (`MUNK_TOKEN`, `MUNK_HOST`)
4. **Defaults** (host defaults to `https://admin.ecma.run`)

### `munk.toml` Template

```toml
[app]
path = "./script.ts"              # (required) Entry-point script, resolved relative to this file
name = "my-func"                  # (optional) Function name
domain = "http://localhost:3000"  # (optional) Server host URL (default: https://admin.ecma.run)
# token = "your-admin-token"      # (optional) Auth token — prefer MUNK_TOKEN env var instead
env = "./prod.env"                # (optional) Path to .env file, resolved relative to this file
static = "./public"               # (optional) Directory of static files to bundle as "munk:static"
cpu = "50ms"                      # (optional) CPU time limit (default: 50ms)
wall = "10s"                      # (optional) Wall time limit (default: 10s)
```

> **Security:** Avoid committing `token` values in `munk.toml` to version control. Use the `MUNK_TOKEN` environment variable or pass `--token` at runtime instead.

---

## Static Files

`munk` supports embedding static files directly into the bundled JavaScript file in two ways:

### 1. Direct Raw Imports

Import individual text or binary files using Deno's import attributes:

```ts
import html from "./index.html" with { type: "text" };
import css from "./style.css" with { type: "text" };
import logo from "./logo.png" with { type: "bytes" };

Munk.serve((req: Request) => {
  const { pathname } = new URL(req.url);
  if (pathname === "/style.css") {
    return new Response(css, { headers: { "content-type": "text/css" } });
  }
  if (pathname === "/logo.png") {
    return new Response(logo, { headers: { "content-type": "image/png" } });
  }
  return new Response(html, { headers: { "content-type": "text/html" } });
});
```

### 2. Static Directory (`munk:static`)

Bundle an entire directory by passing `--static <dir>` or setting `static = "./public"` under `[app]` in `munk.toml`:

```bash
munk bundle ./script.ts --static ./public
# OR
munk deploy ./munk.toml
```

Then import the virtual `munk:static` module in your function:

```ts
import assets, { serveStatic } from "munk:static";

Munk.serve((req: Request) => {
  const staticRes = serveStatic(req);
  if (staticRes) return staticRes;

  return Response.json({ files: Object.keys(assets) });
});
```

- `assets` maps URL paths (e.g. `"/index.html"`, `"/images/logo.png"`) to `{ content, contentType, size }`, where `content` is a `string` for text MIME types and a `Uint8Array` for binary files.
- `serveStatic(req)` handles `GET` and `HEAD` requests, resolves directory `index.html` files, sets `content-type`, and returns `null` when no asset matches.
