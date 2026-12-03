#!/usr/bin/env bash
# agent-reflex installer.
#
# First run: interactively walks through the System One safety/confidence model
# options and the cross-project USER_REFLEX.md location, verifies that the
# configured endpoint actually serves the System One shape
# (<baseURL>/systemone) before anything is written, then installs each piece
# only for the software actually present on PATH. The OpenCode plugin is
# installed through the OpenCode plugin CLI (`opencode plugin add <spec>`)
# as a standard package when that CLI is present: the CLI installs the package
# and adds the entry to the global config, and the installer merges the
# classifier options into that entry. The embeddings endpoint that drives the
# workflow features is added to the options afterward. The repo's agent skill
# (agent-reflex) is installed when it is not installed yet. Re-running only
# updates the plugin: an existing installation is detected (local-copy install
# → migrated to the standard package install), the configured options and an
# already-installed skill are left untouched, and a missing skill is still
# installed.
#
# Requires bash and, for the config merge and the System One endpoint
# verification, bun, node (bundled with npm) or deno — the plugin needs a
# JS/TS runtime to load anyway. Without any of them the endpoint cannot be
# verified (the install proceeds with a clear warning) and the plugin entry is
# printed for a manual paste instead.

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_SRC="$REPO_DIR/plugins/opencode"
SKILL_SRC="$REPO_DIR/.agents/skills/agent-reflex"

# The plugin installs through the OpenCode plugin CLI as a standard package
# (`opencode plugin add <spec>`, or `opencode plugin <spec> -g` on older CLIs).
# The spec is an npm-compatible Git package specifier that resolves to this
# repository's package.json (name "agent-reflex", plugin entry exports["."]
# -> plugins/opencode/index.ts). The external plugins directory copy +
# "./plugins/reflex" config entry path remains only as the legacy fallback
# to the OpenCode CLI.
PLUGIN_SPEC="github:psygreg/agent-reflex"
# Relative package key of the legacy local-copy installs.
LEGACY_PACKAGE="./plugins/reflex"

# The global OpenCode config lives in ~/.config/opencode (XDG) or, with some
# installation methods, ~/.opencode. An existing config file decides the
# directory: the plugin entry's "./plugins/reflex" package path resolves
# relative to the config file, so the plugin copy must live in the same
# directory. A fresh install defaults to the XDG directory.
XDG_CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
CONFIG_DIR=""
CONFIG_FILE=""
for dir in "$XDG_CONFIG_DIR" "$HOME/.opencode"; do
  for f in opencode.json opencode.jsonc; do
    if [ -f "$dir/$f" ]; then
      CONFIG_DIR="$dir"
      CONFIG_FILE="$dir/$f"
      break 2
    fi
  done
done
if [ -z "$CONFIG_DIR" ]; then
  CONFIG_DIR="$XDG_CONFIG_DIR"
fi
PLUGIN_DEST="$CONFIG_DIR/plugins/reflex"

# JS runtime used for the config merge, in order of preference. The merge
# script is plain CommonJS, so bun, node (bundled with npm) and deno all run it.
JS_RUNTIME=""
if command -v bun >/dev/null 2>&1; then
  JS_RUNTIME="bun -e"
elif command -v node >/dev/null 2>&1; then
  JS_RUNTIME="node -e"
elif command -v deno >/dev/null 2>&1; then
  JS_RUNTIME="deno eval"
fi

# Terminal colors, disabled when stdout is not a terminal or NO_COLOR is set
# (https://no-color.org). Piped/non-interactive runs get plain text.
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  BOLD=$'\e[1m' CYAN=$'\e[36m' GREEN=$'\e[32m' YELLOW=$'\e[33m' RED=$'\e[31m' DIM=$'\e[2m' RESET=$'\e[0m'
else
  BOLD="" CYAN="" GREEN="" YELLOW="" RED="" DIM="" RESET=""
fi

msg() { echo "${BOLD}${CYAN}[agent-reflex]${RESET}: $*"; }
warn() { echo "${BOLD}${YELLOW}[agent-reflex]${RESET}: ${BOLD}$*${RESET}"; }
err() { echo "${BOLD}${RED}[agent-reflex]${RESET}: $*" >&2; }

# True when one of the given CLI binaries is on PATH.
have_cli() {
  local c
  for c in "$@"; do
    command -v "$c" >/dev/null 2>&1 && return 0
  done
  return 1
}
die() { err "${RED}$*${RESET}"; exit 1; }

# Resolves one {env:NAME} placeholder the same way the plugin does
# (resolveEnv in plugins/opencode/index.ts). Prints the raw value when the
# string is not a placeholder. The config file keeps the placeholder itself;
# this is only used by the verification probe, which needs the live value.
probe_env_value() {
  local v="$1"
  if [[ "$v" =~ ^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$ ]]; then
    printf '%s' "${!BASH_REMATCH[1]:-}"
  else
    printf '%s' "$v"
  fi
}

# Sanity-checks the collected answers against the exact mis-fills reported in
# the field (a bare port as the baseURL, the model name inside the apiKey
# field, a URL inside the apiKey field), each with the field's contract spelled
# out. These checks run before the probe, since a shuffled field can still
# point at a real server and only the field values would be wrong.
check_field_shuffles() {
  case "$baseURL" in
    http://*|https://*) ;;
    *)
      err "The base URL is not an http(s) address (${BOLD}$baseURL${RESET})."
      err "  ${BOLD}baseURL${RESET} is the classifier server address including /v1 —"
      err "  e.g. http://127.0.0.1:11434/v1 (Ollama), http://127.0.0.1:8080/v1 (llama.cpp)."
      return 1
      ;;
  esac
  case "$model" in
    http://*|https://*)
      err "The classifier model is a URL (${BOLD}$model${RESET}) — the fields are filled swapped."
      err "  ${BOLD}model${RESET} is the model id served at the endpoint (e.g. nimble, jev-latest);"
      err "  ${BOLD}baseURL${RESET} is the server address."
      return 1
      ;;
  esac
  if [ -n "$apiKey" ] && [ "$apiKey" = "$model" ]; then
    err "The API key is identical to the classifier model (${BOLD}$apiKey${RESET}) — the fields are filled swapped."
    err "  ${BOLD}model${RESET} is the model id; ${BOLD}apiKey${RESET} is only the access token ({env:NAME} supported)."
    return 1
  fi
  case "$apiKey" in
    http://*|https://*)
      err "The API key is a URL (${BOLD}$apiKey${RESET}) — the fields are filled swapped."
      err "  ${BOLD}apiKey${RESET} is the access token ({env:NAME} supported); ${BOLD}baseURL${RESET} is the server address."
      return 1
      ;;
  esac
  return 0
}

# Reads the bearer token of the signed-in OpenCode account for the OpenCode Go
# preset. OpenCode Go has no separate installer-visible API key: the token lives
# in the OpenCode credential store, and `auth export` is the CLI surface for it.
# Prints nothing when OpenCode is absent, no account is signed in, the stored
# token is expired (the plugin resolves it at runtime), or the CLI predates
# `auth export`. The secret is only ever passed to the probe through the
# environment; it is never printed.
opencode_go_access_token() {
  local cli="" raw token
  if command -v opencode2 >/dev/null 2>&1; then
    cli="opencode2"
  elif command -v opencode >/dev/null 2>&1; then
    cli="opencode"
  fi
  [ -n "$cli" ] || return 0
  raw="$("$cli" auth export 2>/dev/null)" || return 0

  token="$(printf '%s' "$raw" | $JS_RUNTIME '
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  try {
    const list = JSON.parse(input);
    const entry = Array.isArray(list)
      ? list.find((item) => item && (item.integrationID === "opencode" || item.integrationID === "opencode-go") && item.active !== false)
      : null;
    const value = entry && entry.value;
    if (!value) return;
    if (value.type === "oauth" && value.access) {
      // Only a currently valid token can verify the endpoint; an expired one is
      // refreshed by the plugin itself and is not an install error.
      if (value.expires && value.expires <= Date.now() + 60_000) return;
      process.stdout.write(value.access);
    } else if (value.type === "key" && value.key) {
      process.stdout.write(value.key);
    }
  } catch {}
});' 2>/dev/null)"
  printf '%s' "$token"
}

# Verifies that the configured endpoint actually serves the System One shape:
# asks one real classification question at <baseURL>/systemone and requires the
# typed decision back (answers.<id>.noul, a number in [0, 1]). A plain chat or
# completion server running on the same port is NOT a System One model — the
# probe refuses to let such an endpoint into the config, naming the exact
# failure for the fixes above instead of writing a config every feature would
# fail soft behind. Skippable through AGENT_REFLEX_SKIP_VERIFY=1.
# Skippable through AGENT_REFLEX_SKIP_VERIFY=1. Sets VERIFY_STATE (the fresh
# install dies before drinking anything else): "verified", "skipped" (no
# JS runtime — the install continues with a warning) or "failed" (the caller
# stops).
verify_systemone() {
  VERIFY_STATE="verified"
  [ -n "$JS_RUNTIME" ] || {
    warn "No JS runtime found (bun, node or deno) — the endpoint cannot be verified now."
    warn "Verify <baseURL>/systemone by hand or re-run with bun/node installed."
    VERIFY_STATE="skipped"
    return 0
  }
  if ! check_field_shuffles; then
    VERIFY_STATE="failed"
    return 1
  fi

  local probe_key
  probe_key="$(probe_env_value "$apiKey")"
  if [ "$provider" = "opencode-go" ] && [ -z "$probe_key" ]; then
    probe_key="$(opencode_go_access_token)"
    if [ -n "$probe_key" ]; then
      msg "Using the signed-in OpenCode account to verify the OpenCode Go endpoint."
    else
      warn "No valid OpenCode account credential found (or the CLI has no 'auth export')."
      warn "Sign in through the OpenCode integration, then verify the endpoint later."
      VERIFY_STATE="skipped"
      return 0
    fi
  fi

  if AR_PROBE_BASE_URL="$baseURL" \
  AR_PROBE_PROVIDER="$provider" \
  AR_PROBE_PRESET_URL="${PRESET_URL[$provider]-}" \
  AR_PROBE_MODEL="$model" \
  AR_PROBE_API_KEY="$probe_key" \
  $JS_RUNTIME '
(async () => {
  const die = (message) => { console.error(message); process.exit(1); };
  const base = (process.env.AR_PROBE_BASE_URL || "").replace(/\/+$/, "");
  const provider = process.env.AR_PROBE_PROVIDER || "custom";
  const preset = (process.env.AR_PROBE_PRESET_URL || "").replace(/\/+$/, "");
  const model = process.env.AR_PROBE_MODEL || "";
  const key = process.env.AR_PROBE_API_KEY || "";
  let url = null;
  try { url = new URL(base); } catch { die(`The base URL is not a valid address (${base}).`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    die(`The base URL must be an http(s) address (${base}).`);
  }
  if (url.pathname === "" || url.pathname.replace(/\/+$/, "") === "") {
    console.error("[agent-reflex]: note — the base URL has no path (saw the server origin itself only).");
    console.error("[agent-reflex]: local classifiers route through <baseURL>/systemone, and the local");
    console.error("[agent-reflex]: runtimes serve that under /v1 (e.g. http://127.0.0.1:11434/v1).");
  } else if (!/\/v1$/i.test(url.pathname.replace(/\/+$/, ""))) {    console.error("[agent-reflex]: note — the base URL path does not end in /v1; local runtimes serve the");
    console.error("[agent-reflex]: System One API at /v1/systemone, so the classifier question goes to");
    console.error(`[agent-reflex]: ${base}/systemone as given (custom re-hosts may use another path).`);
  }

  const ask = async () => {
    const response = await fetch(`${base}/systemone`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { "Authorization": `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model,
        state: "agent-reflex installer endpoint verification.",
        questions: {
          probe: { type: "noul", instructions: "Install-time check. Answer with a confidence in [0, 1]." },
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    return response;
  };

  let response;
  try {
    response = await ask();
  } catch (error) {
    const text = String(error && (error.cause?.code ?? error.cause?.message ?? error.message ?? error));
    if (/timeout|abort/i.test(text)) {
      console.error(`${base}/systemone did not answer within 10 seconds.`);
      if (base === preset) console.error("The installed server does not answer on the default port — is it running right now?");
      process.exit(1);
    }
    console.error(`Nothing answered at ${base}/systemone — connection failed (${text}).`);
    if (/refused/i.test(text)) {
      if (base === preset) {
        console.error("That is the default " + provider + " port and no server is listening on it.");
        console.error("If the local server runs on another port, answer n at the");
        console.error("\x27Server runs on this machine?\x27 prompt and enter its base URL (including /v1).");
      } else {
        console.error("The host or port is wrong, or the server is not running right now.");
      }
    } else if (/notfound|ENOTFOUND|getaddrinfo/i.test(text)) {
      console.error("The host name does not resolve — check the address.");
    } else {
      console.error("Check the server address and whether the server is reachable from this machine.");
    }
    process.exit(1);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    const snippet = body.replace(/\s+/g, " ").trim().slice(0, 300);
    if (response.status === 404) {
      console.error(`${base}/systemone answered 404 — the server is up but does not serve the System One API.`);
      console.error("A plain chat/completion server is not a System One model: the plugin needs");
      console.error("llama.cpp 0.6+, Ollama 0.35+ or LM Studio 0.4.26+ with a decision model");
      console.error("(Jev, nimble, d1, liquid-d1...), or a remote System One provider");
      console.error("(TypeSafe API, OpenRouter, the Vercel AI Gateway, OpenCode Zen, OpenCode Go).");
      console.error("Older local runtime versions simply do not have the API yet — update the server.");
      console.error(snippet ? `Server response: ${snippet}` : "");
    } else if (response.status === 401 || response.status === 403) {
      console.error(`${base}/systemone rejected the API key (HTTP ${response.status}${snippet ? `, server said: ${snippet}` : ""})`);
      console.error("The configured apiKey is missing, unset through {env:...}, or wrong for this endpoint.");
    } else {
      console.error(`${base}/systemone answered HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`);
      console.error("The endpoint did not accept the System One shape the plugin sends.");
    }
    process.exit(1);
  }

  let data = null;
  try { data = await response.json(); } catch { data = null; }
  const value = Number(data && data.answers && data.answers.probe && data.answers.probe.noul);
  if (Number.isFinite(value)) {
    process.exit(0);  // verified: the typed System One decision came back
  }
  let snippet = "";
  try { snippet = JSON.stringify(data).slice(0, 200); } catch { snippet = ""; }
  console.error(`${base}/systemone answered 200 but the response is not a System One decision`);
  console.error("(expected answers.probe.noul as a number in [0, 1]). A general chat model is");
  console.error("not a System One model: the classifier needs a decision model (Jev, nimble,");
  console.error("d1, liquid-d1...) served through a System One endpoint (local llama.cpp 0.6+,");
  console.error("Ollama 0.35+ or LM Studio 0.4.26+ with the System One API, or a remote System One");
  console.error("provider).");
  console.error(snippet ? `Response was: ${snippet}` : "");
  process.exit(1);
})().catch((error) => {
  console.error(`[agent-reflex]: probe failed to run: ${(error && error.message) || error}`);
  process.exit(1);
});
'; then
    msg "Endpoint verified: ${DIM}${baseURL}/systemone${RESET} answers the System One shape (model ${BOLD}${model}${RESET})."
  else
    VERIFY_STATE="failed"
    return 1
  fi
}

# ---------------------------------------------------------------
# STANDARD PLUGIN INSTALL (OpenCode plugin CLI).
# ---------------------------------------------------------------
# The plugin installs as a standard package: the CLI installs the package files
# (an npm-compatible Git package, see package.json) and writes the entry into
# the global config itself. Two CLI generations support it:
#   opencode v2:  opencode plugin add <spec>   (global by default)
#   opencode v1:  opencode plugin <spec> -g
# Anything else falls back to the legacy copy layout below.

# Reports which plugin-CLI form is supported: "add" (v2+), "plug" (v1), or "".
plugin_cli_form() {
  if have_cli opencode; then
    if opencode plugin add --help >/dev/null 2>&1; then
      echo "add"
    elif opencode plugin --help >/dev/null 2>&1; then
      echo "plug"
    fi
  fi
}

# Installs the package through the CLI. Prints the CLI output; returns 0 only
# when the CLI ran the install, 1 when no plugin CLI or the install failed.
install_plugin_package() {
  local form out
  form="$(plugin_cli_form)"
  [ -n "$form" ] || return 1
  if [ "$form" = "add" ]; then
    if out=$(opencode plugin add "$PLUGIN_SPEC" 2>&1); then
      echo "$out"
      return 0
    fi
  else
    if out=$(opencode plugin "$PLUGIN_SPEC" -g 2>&1); then
      echo "$out"
      return 0
    fi
  fi
  err "$out"
  return 1
}

# Echoes the config file that holds the standard entry (the CLI may have
# created/merged a different one than the detection above assumed).
find_spec_config() {
  local dir f
  for dir in "$XDG_CONFIG_DIR" "$HOME/.opencode"; do
    for f in opencode.json opencode.jsonc; do
      if [ -f "$dir/$f" ] && grep -qF "$PLUGIN_SPEC" "$dir/$f" 2>/dev/null; then
        echo "$dir/$f"
        return 0
      fi
    done
  done
  # Fall back to the detected legacy entry as the merge target.
  [ -n "$CONFIG_FILE" ] && echo "$CONFIG_FILE"
  return 0
}

# The merge runs JSONC-aware (comments kept, merged file validated) and
# session-independently reads its input from the environment:
#   CONFIG_FILE                 target file (created when missing)
#   PLUGIN_PACKAGE              "package" value of the entry (spec or legacy)
#   PLUGIN_PROVIDER/BASEURL/MODEL/API_KEY/FALLBACK_MODEL/DEBUG_LOG
#                               entry options; empty strings are omitted
#   PLUGIN_MIGRATE              1 = convert a legacy "./plugins/reflex" entry:
#                               its options are carried into the standard entry
#                               and the legacy entry is removed
#   PLUGIN_LEGACY_PACKAGE       legacy package key (default ./plugins/reflex)
#   MSG_PREFIX/MSG_ERROR_PREFIX message prefixes
merge_entry() {
  PLUGIN_PACKAGE="${PLUGIN_PACKAGE:-$PLUGIN_SPEC}" \
  CONFIG_FILE="$CONFIG_FILE" \
  MSG_PREFIX="${BOLD}${CYAN}[agent-reflex]${RESET}: " \
  MSG_ERROR_PREFIX="${BOLD}${RED}[agent-reflex]${RESET}: " \
  $JS_RUNTIME '
(async () => {
    const fs = await import("node:fs");
    const spec = process.env.PLUGIN_PACKAGE || "github:psygreg/agent-reflex";

    // Classifier options arrive as direct PLUGIN_* fields; migration runs do
    // not supply any and lift them from the legacy entry instead.
    const options = {};
    if (process.env.PLUGIN_PROVIDER) options.provider = process.env.PLUGIN_PROVIDER;
    if (process.env.PLUGIN_BASEURL) options.baseURL = process.env.PLUGIN_BASEURL;
    if (process.env.PLUGIN_MODEL) options.model = process.env.PLUGIN_MODEL;
    if (process.env.PLUGIN_API_KEY) options.apiKey = process.env.PLUGIN_API_KEY;
    if (process.env.PLUGIN_FALLBACK_MODEL) options.fallbackModel = process.env.PLUGIN_FALLBACK_MODEL;
    if (process.env.PLUGIN_DEBUG_LOG) options.debugLog = process.env.PLUGIN_DEBUG_LOG;
    if (process.env.PLUGIN_USER_MEMORY_PATH) options.userMemoryPath = process.env.PLUGIN_USER_MEMORY_PATH;

    // Reads the string starting at src[start] (the opening quote) and returns
    // the index just past its closing quote, honoring escapes.
    const stringEnd = (src, start) => {
      let j = start + 1;
      while (j < src.length && src[j] !== "\"") j += src[j] === "\\" ? 2 : 1;
      return j + 1;
    };
    // Blanks out comments while keeping every byte position and newline, with
    // the same string awareness as the scan, so structure tests cannot be
    // fooled by text that only appears inside a comment.
    const maskComments = (src) => {
      let out = "", i = 0;
      while (i < src.length) {
        const c = src[i];
        if (c === "\"") {
          const end = stringEnd(src, i);
          out += src.slice(i, end);
          i = end;
          continue;
        }
        if (c === "/" && src[i + 1] === "/") {
          while (i < src.length && src[i] !== "\n") { out += " "; i += 1; }
          continue;
        }
        if (c === "/" && src[i + 1] === "*") {
          const start = i;
          i += 2;
          while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
          i += 2;
          out += src.slice(start, i).replace(/[^\n]/g, " ");
          continue;
        }
        out += c;
        i += 1;
      }
      return out;
    };
    // String- and comment-aware scan of a JSONC source: reports where the ROOT-LEVEL
    // plugins array lives (key index, its "[" and the matching "]"), and where the
    // last real character ends, so none of them can be fooled by brackets, commas
    // or a "plugins" label that only appear inside comments or strings.
    const scanJsonc = (src) => {
      let i = 0, lastReal = 0, rootClose = -1, depth = 0;
      let pluginsKey = -1, pluginsOpen = -1, pluginsClose = -1;
      while (i < src.length) {
        const c = src[i];
        if (c === "\"") {
          const end = stringEnd(src, i);
          if (depth === 1 && pluginsOpen === -1 && (src.slice(i + 1, end - 1) === "plugins" || src.slice(i + 1, end - 1) === "plugin")) {
            let j = end;
            while (j < src.length && /\s/.test(src[j])) j += 1;
            if (src[j] === ":") {
              j += 1;
              while (j < src.length && /\s/.test(src[j])) j += 1;
              if (src[j] === "[") {
                const open = j;
                let k = j + 1, sq = 1;
                while (k < src.length && sq > 0) {
                  const d = src[k];
                  if (d === "\"") { k = stringEnd(src, k); continue; }
                  if (d === "/" && src[k + 1] === "/") { while (k < src.length && src[k] !== "\n") k += 1; continue; }
                  if (d === "/" && src[k + 1] === "*") { k += 2; while (k < src.length && !(src[k] === "*" && src[k + 1] === "/")) k += 1; k += 2; continue; }
                  if (d === "[") sq += 1;
                  if (d === "]") sq -= 1;
                  k += 1;
                }
                if (sq === 0 && (pluginsOpen === -1 || src.slice(i + 1, end - 1) === "plugins")) {
                  pluginsKey = i; pluginsOpen = open; pluginsClose = k - 1;
                }
              }
            }
          }
          i = end;
          lastReal = i;
          continue;
        }
        if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i += 1; continue; }
        if (c === "/" && src[i + 1] === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1; i += 2; continue; }
        i += 1;
        if (/\s/.test(c)) continue;
        lastReal = i;
        if (c === "{") depth += 1;
        if (c === "}" && --depth === 0 && rootClose === -1) rootClose = i - 1;
      }
      return { lastReal, rootClose, pluginsKey, pluginsOpen, pluginsClose };
    };
    // Moves a closing bracket or brace to a line of its own when it is glued to
    // the end of the line before it, indenting the new line with `indent`. A
    // closer that already sits on its own line keeps the indentation it has.
    const closeOnOwnLine = (src, closeAt, indent) => {
      const lineStart = src.lastIndexOf("\n", closeAt) + 1;
      if (/^[ \t]*$/.test(src.slice(lineStart, closeAt))) return src;
      return src.slice(0, closeAt).replace(/[ \t]+$/, "") + "\n" + indent + src.slice(closeAt);
    };
    // The entry block keeps the 2-space indentation JSON.stringify produces;
    // padLines shifts it to the depth of its own "plugins" array.
    const padLines = (block, pad) => block.split("\n").map((l) => pad + l).join("\n");
    const entry = JSON.stringify(
      Object.keys(options).length > 0 ? { package: spec, options } : { package: spec },
      null,
      2,
    );

    // Walks the plugins array [open..close) and returns one span per element
    // (start/end indexes into src, commas and separators excluded). Strings are
    // skipped atomically and comments ride inside the spans, so element bodies
    // can be masked before they are interpreted. A bare string element (the
    // form the opencode CLI writes) marks its own start, so it is found like
    // any object element.
    const walkArray = (src, open, close) => {
      const items = [];
      let i = open + 1, start = -1, depth = 0;
      while (i < close) {
        const c = src[i];
        if (c === "\"") {
          if (start === -1) start = i;
          i = stringEnd(src, i);
          continue;
        }
        if (c === "/" && src[i + 1] === "/") { while (i < close && src[i] !== "\n") i += 1; continue; }
        if (c === "/" && src[i + 1] === "*") {
          i += 2;
          while (i < close && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
          i += 2;
          continue;
        }
        if (c === "," && depth === 0) {
          if (start !== -1) { items.push({ start, end: i }); start = -1; }
          i += 1;
          continue;
        }
        if (start === -1 && !/[\s]/.test(c)) start = i;
        if (c === "{") depth += 1;
        if (c === "[") depth += 1;
        if (c === "}") depth -= 1;
        if (c === "]") depth -= 1;
        i += 1;
      }
      if (start !== -1) items.push({ start, end: close });
      return items;
    };

    // The "package" value of an element: a quoted string element resolves to
    // itself, an object element is searched for a "package" key.
    const packageOf = (masked) => {
      const str = masked.match(/^"((?:[^"\\]|\\.)*)"$/);
      if (str) return JSON.parse("\"" + str[1] + "\"");
      const inObj = masked.match(/"package"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (inObj) return JSON.parse("\"" + inObj[1] + "\"");
      return null;
    };
    // The "options" object of an element (undefined when absent): try the masked
    // element as plain JSON first (regenerated entries), then lift the options
    // object by brace matching (hand-written entries with comments or trailing
    // commas).
    const optionsOf = (masked) => {
      const leading = masked.replace(/,(\s*[}\]])/g, "$1");
      if (!/^\{/.test(leading)) return undefined;
      try {
        const parsed = JSON.parse(leading);
        if (parsed && typeof parsed === "object" && parsed.options && typeof parsed.options === "object") return parsed.options;
      } catch { /* fall through to the brace-matched lift */ }
      const m = leading.match(/"options"\s*:\s*\{/);
      if (!m) return undefined;
      let i = m.index + m[0].length - 1, depth = 0, inStr = false;
      for (; i < leading.length; i++) {
        const ch = leading[i];
        if (inStr) { if (ch === "\\") i += 1; else if (ch === "\"") inStr = false; continue; }
        if (ch === "\"") inStr = true;
        else if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            try { return JSON.parse(leading.slice(m.index + m[0].length - 1, i + 1).replace(/,(\s*[}\]])/g, "$1")); } catch { return undefined; }
          }
        }
      }
      return undefined;
    };
    // Whitespace indent of the line an element starts on; an element that does
    // not own the start of its line (inline array entries) gets the array own
    // indentation instead so replacement text has a clean whitespace prefix.
    const indentAt = (src, index, fallback) => {
      const lineStart = src.lastIndexOf("\n", index) + 1;
      const prefix = src.slice(lineStart, index);
      if (/^[ \t]*$/.test(prefix)) return (/^[ \t]*/.exec(prefix) || [""])[0];
      return fallback;
    };

    const path = process.env.CONFIG_FILE || "";
    let text = path && fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "";
    let actions = [];
    let actionLines = [];

    if (text.trim() === "") {
      fs.writeFileSync(path, `{\n  "plugins": [\n${padLines(entry, "    ")}\n  ]\n}\n`);
      console.log(`${process.env.MSG_PREFIX}Plugin entry added to ${path || "(new config file)"}`);
      return;
    }

    let scan = scanJsonc(text);
    if (scan.pluginsClose === -1) {
      console.error(`${process.env.MSG_ERROR_PREFIX}The plugin array is never closed — fix the config by hand.`);
      process.exit(1);
    }

    const baseIndent = (/^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", scan.pluginsKey) + 1, scan.pluginsKey)) || [""])[0] || "";
    const elementFallbackIndent = baseIndent + "  ";
    const items = walkArray(text, scan.pluginsOpen, scan.pluginsClose);
    const infos = items.map((item, index) => {
      const masked = maskComments(text.slice(item.start, item.end)).trim();
      return { index, item, masked, pkg: packageOf(masked), options: optionsOf(masked) };
    });

    // --- migration: locate the legacy local-copy entry, lift its options,
    // --- and splice it out FIRST (mutations run on the live text; the entry
    // --- insert/replace pass runs afterwards on the recomputed text).
    const legacyPackage = process.env.PLUGIN_LEGACY_PACKAGE || "./plugins/reflex";
    if (process.env.PLUGIN_MIGRATE === "1") {
      const legacy = infos.find((i) => i.pkg === legacyPackage);
      if (legacy && legacy.options && Object.keys(options).length === 0) {
        for (const [key, value] of Object.entries(legacy.options)) {
          if (value !== undefined && value !== null && value !== "") options[key] = value;
        }
      }
      if (legacy) {
        // Remove the legacy element and one adjacent comma: with a following
        // sibling the trailing separator goes, otherwise the leading one does.
        let start = legacy.item.start, end = legacy.item.end;
        // A line comment directly above the element belongs to it visually;
        // cut it too so a removed last element does not leave a stray badge.
        for (;;) {
          const bridge = text.slice(0, start);
          const m = /\n[ \t]*\/\/[^\n]*\n[ \t]*$/.exec(bridge);
          if (!m) break;
          start = m.index;
        }
        const next = infos[legacy.index + 1];
        if (next) {
          const between = text.slice(legacy.item.end, next.item.start);
          const commaAt = between.indexOf(",");
          if (commaAt !== -1) end = legacy.item.end + commaAt + 1 + (/^[\s]*$/.test(between.slice(commaAt + 1)) ? between.length - commaAt - 1 : 0);
        } else if (infos.length > 1) {
          const prev = infos[legacy.index - 1];
          const between = text.slice(prev.item.end, legacy.item.start);
          const commaAt = between.lastIndexOf(",");
          if (commaAt !== -1) start = prev.item.end + commaAt;
        }
        text = text.slice(0, start) + text.slice(end);
        actionLines.push(`removed legacy plugin entry (${legacy.pkg})`);
      }
      // Recompute everything the options-carrying pass needs against the
      // text with the legacy entry gone.
      scan = scanJsonc(text);
      const items2 = walkArray(text, scan.pluginsOpen, scan.pluginsClose);
      const infosRec = [];
      items2.forEach((item, index) => {
        const masked = maskComments(text.slice(item.start, item.end)).trim();
        infosRec.push({ index, item, masked, pkg: packageOf(masked), options: optionsOf(masked) });
      });
      // Replace the element list with the post-migration one.
      infos.length = 0;
      for (const info of infosRec) infos.push(info);
    }

    // --- standard entry: replace an exact-package string entry, or merge into
    // --- an object entry for the same package; convert the string entry the
    // --- CLI wrote; duplicate spec entries collapse into the first one.
    const specEntries = infos.filter((i) => i.pkg === spec);
    if (specEntries.length > 0) {
      const primary = specEntries[0];
      const indent = indentAt(text, primary.item.start, elementFallbackIndent);
      const existing = primary.options;
      let replaced = { package: spec };
      if (existing && process.env.PLUGIN_MIGRATE === "1") {
        // Migration keeps whatever the migrated copy already carried; env
        // answers (fresh installs) intentionally overwrite.
        replaced = { package: spec, options: existing };
      } else if (Object.keys(options).length > 0) {
        replaced = { package: spec, options };
      }
      text = text.slice(0, primary.item.start) + padLines(JSON.stringify(replaced, null, 2), indent) + text.slice(primary.item.end);
      actionLines.push(specEntries.length > 1
        ? `consolidated ${specEntries.length} plugin entries for ${spec} into one`
        : existing ? "updated plugin entry options" : "converted the package entry to the options form");
      // Extra string-form duplicates of the same spec go away (spliced after
      // the primary replacement changed the text, so recompute boundaries).
      for (const extra of specEntries.slice(1)) {
        let start = extra.item.start, end = extra.item.end;
        if (text.slice(end, end + 1) === ",") end += 1;
        else {
          let p = start - 1;
          while (p >= 0 && /[\s]/.test(text[p])) p -= 1;
          if (text[p] === ",") start = p;
        }
        text = text.slice(0, start) + text.slice(end);
        scan = scanJsonc(text);
        if (scan.pluginsOpen === -1) break;
      }
    } else {
      // Insert as the first entry of the current plugins array.
      scan = scanJsonc(text);
      const open = scan.pluginsOpen + 1;
      const lineStart = text.lastIndexOf("\n", scan.pluginsKey) + 1;
      const lineEnd = text.indexOf("\n", scan.pluginsKey);
      const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
      const arrayBaseIndent = (/^([ \t]*)/.exec(line) || ["", ""])[1] || "";
      const indent = arrayBaseIndent + "  ";
      // An array holding nothing but comments counts as empty: on a migrated
      // file whose sole entry was just removed, comments-only bodies also
      // take the entry without a separator comma.
      const empty = /^\s*$/.test(maskComments(text.slice(open, scan.pluginsClose)));
      const entryFinal = JSON.stringify(
        Object.keys(options).length > 0 ? { package: spec, options } : { package: spec },
        null,
        2,
      );
      text = text.slice(0, open) + "\n" + padLines(entryFinal, indent) + (empty ? "" : ",") + text.slice(open);
      actionLines.push("added plugin entry");
    }

    // The closing bracket of the array and of the root object do not share
    // their line with the (possibly multi-line) entry before them.
    scan = scanJsonc(text);
    if (scan.pluginsClose !== -1) {
      const arrayBaseIndent = (/^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", scan.pluginsKey) + 1, scan.pluginsKey)) || [""])[0] || "";
      text = closeOnOwnLine(text, scan.pluginsClose, arrayBaseIndent);
    }
    scan = scanJsonc(text);
    if (scan.rootClose !== -1) {
      text = closeOnOwnLine(text, scan.rootClose, (/^[ \t]*/.exec(text) || [""])[0] || "");
    }

    // Validate before committing: back up, strip comments and trailing
    // commas, and make sure the merged file still parses.
    const stripJsonc = (src) => {
      let out = "", i = 0, inString = false;
      while (i < src.length) {
        const c = src[i];
        if (inString) {
          out += c;
          if (c === "\\") { out += src[i + 1] ?? ""; i += 2; continue; }
          if (c === "\"") inString = false;
          i += 1;
          continue;
        }
        if (c === "\"") { inString = true; out += c; i += 1; continue; }
        if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i += 1; continue; }
        if (c === "/" && src[i + 1] === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1; i += 2; continue; }
        out += c;
        i += 1;
      }
      return out.replace(/,\s*([\]}])/g, "$1");
    };
    fs.copyFileSync(path, path + ".agent-reflex.bak");
    fs.writeFileSync(path, text);
    try {
      JSON.parse(stripJsonc(fs.readFileSync(path, "utf8")));
    } catch (error) {
      fs.copyFileSync(path + ".agent-reflex.bak", path);
      console.error(`${process.env.MSG_ERROR_PREFIX}Merged config failed validation (${error.message}) — original restored, backup kept at ${path}.agent-reflex.bak`);
      process.exit(1);
    }
    for (const line of actionLines) console.log(`${process.env.MSG_PREFIX}${line} (${path})`);
})().catch((error) => {
  console.error(`${process.env.MSG_ERROR_PREFIX}${(error && error.message) || error}`);
  process.exit(1);
});
  '
}

# Classifier presets: default base URL and suggested model per provider.
declare -A PRESET_URL=(
  [llamacpp]="http://127.0.0.1:8080/v1"
  [ollama]="http://127.0.0.1:11434/v1"
  [lmstudio]="http://127.0.0.1:1234/v1"
  [typesafe]="https://api.typesafe.ai/v1"
  [openrouter]="https://openrouter.ai/api/v1"
  [vercel]="https://ai-gateway.vercel.sh/typesafe/v1"
  [opencode]="https://opencode.ai/zen/v1"
  [opencode-go]="https://opencode.ai/inference/go/systemone/v1"
)
declare -A PRESET_MODEL=(
  [llamacpp]=""
  [ollama]="nimble"
  [lmstudio]=""
  [typesafe]="jev-latest"
  [openrouter]="~typesafe/jev-latest"
  [vercel]="typesafe-ai/jev"
  [opencode]="jev-1.13"
  [opencode-go]="jev-1.14"
)
declare -A PRESET_HINT=(
  [llamacpp]="the decision model your llama-server serves (e.g. liquid-d1, kev)"
  [ollama]="decision model like nimble (bundled with Ollama 0.35+) or d1"
  [lmstudio]="the decision model id from the LM Studio catalog"
  [typesafe]="jev-latest or a pinned release"
  [openrouter]="typesafe/jev-1.14 or ~typesafe/jev-latest"
  [vercel]="typesafe-ai/jev"
  [opencode]="jev-1.13, or the limited-time free jev-1.13-free"
  [opencode-go]="jev-1.14, billed to the signed-in OpenCode Go subscription"
)

update_files() {
  mkdir -p "$PLUGIN_DEST"
  cp "$PLUGIN_SRC"/*.ts "$PLUGIN_DEST"/
  msg "Plugin files updated in ${DIM}${PLUGIN_DEST}${RESET}"
}

# The repo's agent skill (agent-reflex), installed through the skills CLI
# (bunx or npx) so there is exactly one canonical, CLI-managed copy — the
# installer never creates a second installation path itself. Copies the CLI
# already manages (~/.agents/skills, ~/.claude/skills) or a pre-existing
# OpenCode copy are detected and left untouched; the skill itself carries a
# repo-clone fallback for running outside the repository.

# Runtime for the skills CLI: bunx (bun) or npx (node, bundled with npm).
SKILLS_CLI=""
if command -v bunx >/dev/null 2>&1; then
  SKILLS_CLI="bunx skills"
elif command -v npx >/dev/null 2>&1; then
  SKILLS_CLI="npx --yes skills"
fi

install_skill() {
  if [ ! -f "$SKILL_SRC/SKILL.md" ]; then
    return
  fi
  if [ -z "$SKILLS_CLI" ]; then
    warn "Skill agent-reflex not installed: no skills CLI runtime (bunx or npx)."
    warn "Install it later with: npx skills add psygreg/agent-reflex --skill agent-reflex -a opencode -g"
    return
  fi
  local output
  if output=$($SKILLS_CLI add "$REPO_DIR" --skill agent-reflex -a opencode -g -y 2>&1); then
    msg "Skill agent-reflex installed through the skills CLI."
  else
    warn "Skill agent-reflex not installed — the skills CLI failed:"
    printf '%s\n' "$output" | sed 's/^/  /'
  fi
}

# ---------------------------------------------------------------
# UPDATE MODE: an existing installation is only brought up to date.
# ---------------------------------------------------------------
# A legacy local-copy install (plugins/reflex + "./plugins/reflex" entry) is
# migrated to the standard package install (options carried over, stale copy
# removed) when the OpenCode plugin CLI can install the package. A standard
# install is left as-is: unpinned npm/Git package plugins refresh on server
# startup (`opencode plugin update agent-reflex` forces it), and the configured
# options are never touched on re-runs.
legacy_install=0
standard_install=0
[ -f "$PLUGIN_DEST/index.ts" ] && legacy_install=1
if [ -n "$CONFIG_FILE" ] && grep -qF "$LEGACY_PACKAGE" "$CONFIG_FILE" 2>/dev/null; then
  legacy_install=1
fi
if [ -n "$CONFIG_FILE" ] && grep -qF "$PLUGIN_SPEC" "$CONFIG_FILE" 2>/dev/null; then
  standard_install=1
fi
if [ "$legacy_install" = 1 ] || [ "$standard_install" = 1 ]; then
  migrated=0
  if have_cli opencode && [ "$legacy_install" = 1 ]; then
    cli_output=""
    if cli_output=$(install_plugin_package); then
      echo "$cli_output" | sed 's/^/  /'
      [ -z "$CONFIG_FILE" ] && CONFIG_FILE="$CONFIG_DIR/opencode.json"
      if spec_file="$(find_spec_config)" && [ -n "$spec_file" ]; then
        CONFIG_FILE="$spec_file"
      fi
      if [ -n "$JS_RUNTIME" ]; then
        if PLUGIN_PACKAGE="$PLUGIN_SPEC" PLUGIN_LEGACY_PACKAGE="$LEGACY_PACKAGE" PLUGIN_MIGRATE=1 CONFIG_FILE="$CONFIG_FILE" \
          MSG_PREFIX="${BOLD}${CYAN}[agent-reflex]${RESET}: " \
          MSG_ERROR_PREFIX="${BOLD}${RED}[agent-reflex]${RESET}: " \
          merge_entry; then
          rm -rf "$PLUGIN_DEST"
          msg "Legacy local copy migrated to the standard plugin package (${DIM}${PLUGIN_SPEC}${RESET})."
          migrated=1
        fi
      fi
    else
      warn "The plugin package could not be installed through the opencode CLI —"
      warn "the legacy local copy stays in place. Re-run the installer later or run:"
      warn "  opencode plugin add $PLUGIN_SPEC"
    fi
  fi
  if [ "$legacy_install" = 1 ] && [ "$migrated" = 0 ]; then
    update_files
  fi
  install_skill
  msg "Existing installation detected — options left untouched."
  if [ "$migrated" = 1 ]; then
    msg "Restart OpenCode ${BOLD}(opencode service restart)${RESET} to load the standard plugin."
  elif have_cli opencode; then
    msg "Restart OpenCode ${BOLD}(opencode service restart)${RESET} to reload the plugin."
  fi
  exit 0
fi

# ---------------------------------------------------------------
# FRESH INSTALL: ask for the classifier options.
# ---------------------------------------------------------------
  if [ ! -d "$PLUGIN_SRC" ]; then
    die "plugins/opencode not found next to install.sh — run from the repository root."
  fi

# The classifier options below configure OpenCode's plugin. When OpenCode is not
# installed there is nothing to configure and nothing to copy, so stop before
# prompting instead of collecting answers that would be discarded.
if ! have_cli opencode; then
  echo
  warn "The opencode CLI was not found on PATH — nothing to install."
  exit 0
fi

# Prompt helper: reads one line, applies DEFAULT when the line is empty, and
# exits cleanly when stdin closes (EOF) instead of looping or aborting.
ask() {
  local __var="$1" __prompt="$2" __default="${3-}" __val=""
  if ! read -r -p "$__prompt" __val; then
    echo >&2
    err "No input available (stdin closed). Re-run and answer the prompts."
    exit 1
  fi
  printf -v "$__var" '%s' "${__val:-$__default}"
}

# The platform's Documents directory, used as the default location for the
# cross-project USER_REFLEX.md. Linux asks XDG first (xdg-user-dir, then
# ~/.config/user-dirs.dirs); macOS and Windows use the conventional folder.
# A configured XDG value equal to $HOME means "not configured", so the
# conventional Documents folder is preferred over dumping the file in $HOME.
default_documents_dir() {
  local dir="" config_home="${XDG_CONFIG_HOME:-$HOME/.config}"
  if [ -n "${XDG_DOCUMENTS_DIR:-}" ]; then
    dir="$XDG_DOCUMENTS_DIR"
  elif command -v xdg-user-dir >/dev/null 2>&1; then
    dir="$(xdg-user-dir DOCUMENTS 2>/dev/null || true)"
  fi
  if [ -z "$dir" ] && [ -f "$config_home/user-dirs.dirs" ]; then
    dir="$(sed -n 's/^XDG_DOCUMENTS_DIR="\(.*\)"$/\1/p' "$config_home/user-dirs.dirs" 2>/dev/null | head -n1)"
    dir="${dir/#\$HOME/$HOME}"
  fi
  if [ -z "$dir" ] || [ "$dir" = "$HOME" ]; then
    dir="$HOME/Documents"
  fi
  printf '%s' "$dir"
}

echo "${BOLD}agent-reflex setup${RESET} — the plugin needs a ${CYAN}${BOLD}System One decision model${RESET} for command safety and confidence checks."
echo "It is asked through the System One endpoint at ${DIM}<baseURL>/systemone${RESET}."
echo "${DIM}The workflow features (complexity, tool exposure, compaction, memory, search) also use an"
echo "embeddings endpoint; add an \"embeddings\" object to the plugin options after this setup.${RESET}"
echo

echo "${BOLD}Which provider serves the decision model?${RESET}"
echo "  ${CYAN}1)${RESET} ${BOLD}llamacpp${RESET}    ${DIM}local llama.cpp server${RESET}"
echo "  ${CYAN}2)${RESET} ${BOLD}ollama${RESET}      ${DIM}local Ollama (0.35 onwards)${RESET}"
echo "  ${CYAN}3)${RESET} ${BOLD}lmstudio${RESET}    ${DIM}local LM Studio (0.4.26 onwards)${RESET}"
echo "  ${CYAN}4)${RESET} ${BOLD}typesafe${RESET}    ${DIM}TypeSafe API, Jev (api.typesafe.ai)${RESET}"
echo "  ${CYAN}5)${RESET} ${BOLD}openrouter${RESET}  ${DIM}OpenRouter${RESET}"
echo "  ${CYAN}6)${RESET} ${BOLD}vercel${RESET}      ${DIM}Vercel AI Gateway${RESET}"
echo "  ${CYAN}7)${RESET} ${BOLD}opencode${RESET}    ${DIM}OpenCode Zen${RESET}"
echo "  ${CYAN}8)${RESET} ${BOLD}opencode-go${RESET} ${DIM}OpenCode Go, Jev (uses your signed-in account)${RESET}"
echo "  ${CYAN}9)${RESET} ${BOLD}custom${RESET}      ${DIM}any other System One endpoint${RESET}"
ask choice "${BOLD}Provider${RESET} ${DIM}[1-9]${RESET}: "
case "$choice" in
  1) provider="llamacpp" ;;
  2) provider="ollama" ;;
  3) provider="lmstudio" ;;
  4) provider="typesafe" ;;
  5) provider="openrouter" ;;
  6) provider="vercel" ;;
  7) provider="opencode" ;;
  8) provider="opencode-go" ;;
  9) provider="custom" ;;
  *) die "Invalid choice." ;;
esac

baseURL=""
case "$provider" in
  llamacpp|ollama|lmstudio)
    ask local_yn "${BOLD}Server runs on this machine?${RESET} ${DIM}[Y/n]${RESET}: " "Y"
    if [[ ! "$local_yn" =~ ^[nN] ]]; then
      baseURL="${PRESET_URL[$provider]}"
    else
      ask baseURL "${BOLD}Base URL of the remote server, including /v1${RESET} ${DIM}(e.g. http://192.168.1.10:8080/v1)${RESET}: "
      if [ -z "$baseURL" ]; then die "A base URL is required for a remote server."; fi
    fi
    ;;
  custom)
    ask baseURL "${BOLD}Base URL of the System One endpoint, including /v1${RESET}: "
    if [ -z "$baseURL" ]; then die "A base URL is required."; fi
    ;;
  *)
    baseURL="${PRESET_URL[$provider]}"
    ;;
esac

# The custom provider has no preset entries, so both keys are read with a
# default — an unset associative-array key aborts the script under set -u.
model_default="${PRESET_MODEL[$provider]-}"
model_hint="${PRESET_HINT[$provider]-the model id served by the endpoint}"
if [ -n "$model_default" ]; then
  ask model "${BOLD}Classifier model${RESET} ${DIM}[${model_default}]${RESET}: " "$model_default"
else
  while :; do
    ask model "${BOLD}Classifier model${RESET} ${DIM}(${model_hint})${RESET}: "
    [ -n "$model" ] && break
    err "The classifier model is required."
  done
fi

case "$provider" in
  llamacpp|ollama|lmstudio)
    ask apiKey "${BOLD}API key for the server, if it requires one${RESET} ${DIM}(optional, {env:NAME} supported)${RESET}: "
    ;;
  opencode-go)
    ask apiKey "${BOLD}API key${RESET} ${DIM}(optional, blank uses your signed-in OpenCode account)${RESET}: "
    if [ -z "$apiKey" ]; then
      msg "OpenCode Go will use the account signed in through the OpenCode integration."
    fi
    ;;
  *)
    ask apiKey "${BOLD}API key${RESET} ${DIM}({env:NAME} supported, e.g. {env:TYPESAFE_API_KEY})${RESET}: "
    if [ -z "$apiKey" ]; then
      warn "No key given — ${BOLD}${provider}${RESET} normally requires one; add ${BOLD}\"apiKey\"${RESET} later if calls fail."
    fi
    ;;
esac

ask fallbackModel "${BOLD}Fallback classifier model on the same endpoint, retried if the primary rejects requests${RESET} ${DIM}(optional)${RESET}: "
ask debugLog "${BOLD}Debug log file for outgoing request bodies${RESET} ${DIM}(optional, blank to skip)${RESET}: "

# Cross-project user-preference memory. The location is asked here, not inside
# the embeddings object, so answering it never opts the installation into the
# embeddings group: the path is recorded and takes effect when embeddings are
# configured. The user is told to keep the file findable because it is theirs
# to move, back up or copy to another machine.
echo
echo "${BOLD}User preference memory${RESET} ${DIM}(used by the embeddings-driven features)${RESET}"
echo "agent-reflex can keep a cross-project ${BOLD}USER_REFLEX.md${RESET} of your standing preferences —"
echo "communication style, tools, workflows, personal context — and apply them in every project and task,"
echo "with or without a .ai/ directory. It activates together with the embeddings endpoint."
echo "Until those are configured, the file is simply not created or read."
echo "Store it somewhere you can ${BOLD}easily find and remember${RESET}: you may want to move, back up or copy"
echo "this file to another machine later, so a short, obvious path works better than a deep one."
documents_dir="$(default_documents_dir)"
echo "${DIM}Default: ${documents_dir}/USER_REFLEX.md${RESET} (press Enter to accept it)"
ask userMemoryInput "${BOLD}Directory for USER_REFLEX.md${RESET} ${DIM}[${documents_dir}]${RESET}: " "$documents_dir"
case "$userMemoryInput" in
  "~") userMemoryInput="$HOME" ;;
  "~/"*) userMemoryInput="$HOME/${userMemoryInput#\~/}" ;;
esac
[ -n "$userMemoryInput" ] || userMemoryInput="$documents_dir"
case "$userMemoryInput" in
  *.md) userMemoryPath="$userMemoryInput" ;;
  *) userMemoryPath="${userMemoryInput%/}/USER_REFLEX.md" ;;
esac
# A relative answer is resolved against the home directory, not against the
# repository the installer happens to run from.
if [[ "$userMemoryPath" != /* ]] && ! [[ "$userMemoryPath" =~ ^[A-Za-z]:[\\/] ]]; then
  userMemoryPath="$HOME/$userMemoryPath"
fi
msg "User memory file: ${BOLD}${userMemoryPath}${RESET} ${DIM}(change it later with the \"userMemoryPath\" option)${RESET}"

# ---------------------------------------------------------------
# ENDPOINT VERIFICATION (System One probe).
# ---------------------------------------------------------------
# Nothing is written until the configured endpoint answers a real System One
# question at <baseURL>/systemone with the configured model. This is the check
# that keeps a wrong port, a plain chat/completions server or a swapped field
# from reaching the config: those installs act broken silently — every
# classifier question fails soft — and said failures are exactly the user
# report this probe answers ("default port as the baseURL, another one as the
# model, the model name in the apiKey field").
VERIFY_STATE="verified"
if [ "${AGENT_REFLEX_SKIP_VERIFY:-0}" != "1" ]; then
  if ! verify_systemone; then
    die "Classifier verification failed — nothing was installed or written."
  fi
fi

# ---------------------------------------------------------------
# Install the standard plugin package, the skill, and merge the config entry.
# ---------------------------------------------------------------
install_skill

make_entry() {
  PLUGIN_PROVIDER="$provider" \
  PLUGIN_BASEURL="$baseURL" \
  PLUGIN_MODEL="$model" \
  PLUGIN_API_KEY="$apiKey" \
  PLUGIN_FALLBACK_MODEL="$fallbackModel" \
  PLUGIN_DEBUG_LOG="$debugLog" \
  PLUGIN_USER_MEMORY_PATH="$userMemoryPath" \
  CONFIG_FILE="$CONFIG_FILE" \
  MSG_PREFIX="${BOLD}${CYAN}[agent-reflex]${RESET}: " \
  MSG_ERROR_PREFIX="${BOLD}${RED}[agent-reflex]${RESET}: " \
  $JS_RUNTIME '
(async () => {
    const fs = await import("node:fs");
    const options = {
      provider: process.env.PLUGIN_PROVIDER,
      ...(process.env.PLUGIN_BASEURL ? { baseURL: process.env.PLUGIN_BASEURL } : {}),
      model: process.env.PLUGIN_MODEL,
      ...(process.env.PLUGIN_API_KEY ? { apiKey: process.env.PLUGIN_API_KEY } : {}),
      ...(process.env.PLUGIN_FALLBACK_MODEL ? { fallbackModel: process.env.PLUGIN_FALLBACK_MODEL } : {}),
      ...(process.env.PLUGIN_DEBUG_LOG ? { debugLog: process.env.PLUGIN_DEBUG_LOG } : {}),
      ...(process.env.PLUGIN_USER_MEMORY_PATH ? { userMemoryPath: process.env.PLUGIN_USER_MEMORY_PATH } : {}),
    };
    // The entry block keeps the 2-space indentation JSON.stringify produces;
    // each use site shifts it to the depth of its own "plugins" array.
    const entry = JSON.stringify({ package: "./plugins/reflex", options }, null, 2);
    const padLines = (block, pad) => block.split("\n").map((l) => pad + l).join("\n");
    // Reads the string starting at src[start] (the opening quote) and returns
    // the index just past its closing quote, honoring escapes.
    const stringEnd = (src, start) => {
      let j = start + 1;
      while (j < src.length && src[j] !== "\"") j += src[j] === "\\" ? 2 : 1;
      return j + 1;
    };
    // String- and comment-aware scan of a JSONC source: reports where the last
    // real character ends (comments and blank space excluded), which "}" closes
    // the root object, and where the ROOT-LEVEL "plugins" array lives (key
    // index, its "[" and the matching "]"), so none of them can be fooled by
    // brackets, commas or a "plugins" label that only appear inside comments or
    // strings. A nested "plugins" array (inside a provider block, say) is not
    // the array the entry belongs to and is ignored.
    const scanJsonc = (src) => {
      let i = 0, lastReal = 0, rootClose = -1, depth = 0;
      let pluginsKey = -1, pluginsOpen = -1, pluginsClose = -1;
      while (i < src.length) {
        const c = src[i];
        if (c === "\"") {
          const end = stringEnd(src, i);
          if (depth === 1 && pluginsOpen === -1 && src.slice(i + 1, end - 1) === "plugins") {
            let j = end;
            while (j < src.length && /\s/.test(src[j])) j += 1;
            if (src[j] === ":") {
              j += 1;
              while (j < src.length && /\s/.test(src[j])) j += 1;
              if (src[j] === "[") {
                pluginsKey = i;
                pluginsOpen = j;
                let k = j + 1, sq = 1;
                while (k < src.length && sq > 0) {
                  const d = src[k];
                  if (d === "\"") { k = stringEnd(src, k); continue; }
                  if (d === "/" && src[k + 1] === "/") { while (k < src.length && src[k] !== "\n") k += 1; continue; }
                  if (d === "/" && src[k + 1] === "*") { k += 2; while (k < src.length && !(src[k] === "*" && src[k + 1] === "/")) k += 1; k += 2; continue; }
                  if (d === "[") sq += 1;
                  if (d === "]") sq -= 1;
                  k += 1;
                }
                pluginsClose = sq === 0 ? k - 1 : -1;
              }
            }
          }
          i = end;
          lastReal = i;
          continue;
        }
        if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i += 1; continue; }
        if (c === "/" && src[i + 1] === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1; i += 2; continue; }
        i += 1;
        if (/\s/.test(c)) continue;
        lastReal = i;
        if (c === "{") depth += 1;
        if (c === "}" && --depth === 0 && rootClose === -1) rootClose = i - 1;
      }
      return { lastReal, rootClose, pluginsKey, pluginsOpen, pluginsClose };
    };
    // Blanks out comments while keeping every byte position and newline, with
    // the same string awareness as the scan, so structure tests cannot be
    // fooled by text that only appears inside a comment.
    const maskComments = (src) => {
      let out = "", i = 0;
      while (i < src.length) {
        const c = src[i];
        if (c === "\"") {
          const end = stringEnd(src, i);
          out += src.slice(i, end);
          i = end;
          continue;
        }
        if (c === "/" && src[i + 1] === "/") {
          while (i < src.length && src[i] !== "\n") { out += " "; i += 1; }
          continue;
        }
        if (c === "/" && src[i + 1] === "*") {
          const start = i;
          i += 2;
          while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
          i += 2;
          out += src.slice(start, i).replace(/[^\n]/g, " ");
          continue;
        }
        out += c;
        i += 1;
      }
      return out;
    };
    // Moves a closing bracket or brace to a line of its own when it is glued to
    // the end of the line before it, indenting the new line with `indent`. A
    // closer that already sits on its own line keeps the indentation it has.
    const closeOnOwnLine = (src, closeAt, indent) => {
      const lineStart = src.lastIndexOf("\n", closeAt) + 1;
      if (/^[ \t]*$/.test(src.slice(lineStart, closeAt))) return src;
      return src.slice(0, closeAt).replace(/[ \t]+$/, "") + "\n" + indent + src.slice(closeAt);
    };

    const path = process.env.CONFIG_FILE || "";
    let text = path && fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "";

    if (text.trim() === "") {
      fs.writeFileSync(path, `{\n  "plugins": [\n${padLines(entry, "    ")}\n  ]\n}\n`);
    } else {
      let scan = scanJsonc(text);
      if (scan.pluginsOpen !== -1) {
        if (scan.pluginsClose === -1) {
          console.error(`${process.env.MSG_ERROR_PREFIX}The "plugins" array is never closed — fix the config by hand.`);
          process.exit(1);
        }
        // Insert as the first entry of the existing root "plugins" array,
        // keeping the file textual (comments and formatting are preserved).
        const open = scan.pluginsOpen + 1;
        const lineStart = text.lastIndexOf("\n", scan.pluginsKey) + 1;
        const lineEnd = text.indexOf("\n", scan.pluginsKey);
        const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
        const baseIndent = (/^([ \t]*)/.exec(line) || ["", ""])[1] || "";
        const indent = baseIndent + "  ";
        // An array holding nothing but comments counts as empty: the entry goes
        // between the brackets without a comma.
        const empty = /^\s*$/.test(maskComments(text.slice(open, scan.pluginsClose)));
        text = text.slice(0, open) + "\n" + padLines(entry, indent) + (empty ? "" : ",") + text.slice(open);
        // The closing bracket of the array does not share its line with the
        // entry (or the last element) before it: it gets its own line at the
        // indentation of the "plugins" key.
        scan = scanJsonc(text);
        if (scan.pluginsClose !== -1) {
          text = closeOnOwnLine(text, scan.pluginsClose, baseIndent);
        }
      } else {
        // No plugins key: add one before the root closing brace. The comma goes
        // after the last real value — never after a comment — and a trailing
        // comma (or an empty root object) must not produce a double comma.
        const trimmed = text.replace(/\s+$/, "");
        const rootClose = scanJsonc(trimmed).rootClose;
        if (rootClose === -1) {
          console.error(`${process.env.MSG_ERROR_PREFIX}Config file has no closing brace — not a JSON object?`);
          process.exit(1);
        }
        const core = trimmed.slice(0, rootClose).replace(/\s+$/, "");
        const lastReal = scanJsonc(core).lastReal;
        const prev = core[lastReal - 1];
        const comma = lastReal > 0 && prev !== "," && prev !== "{" ? "," : "";
        // The root closing brace keeps its own line and the indentation it
        // already had there; glued to the line before (minified or inline) it
        // closes at the indentation of the first line of the file.
        const braceLineStart = trimmed.lastIndexOf("\n", rootClose) + 1;
        const bracePrefix = trimmed.slice(braceLineStart, rootClose);
        const firstIndent = (/^[ \t]*/.exec(text) || [""])[0] || "";
        const closeIndent = /^[ \t]*$/.test(bracePrefix) ? bracePrefix : firstIndent;
        const head =
          core.slice(0, lastReal) + comma + core.slice(lastReal) +
          `\n  "plugins": [\n${padLines(entry, "    ")}\n  ]`;
        text = closeOnOwnLine(head + trimmed.slice(rootClose), head.length, closeIndent) + "\n";
      }
      // Whichever branch spliced the text, the root closing brace does not
      // share its line with the "]" before it (a minified file arrives that
      // way): move it to a line of its own.
      const mergedClose = scanJsonc(text).rootClose;
      if (mergedClose !== -1) {
        text = closeOnOwnLine(text, mergedClose, (/^[ \t]*/.exec(text) || [""])[0] || "");
      }
      // Validate before committing: back up, strip comments and trailing
      // commas, and make sure the merged file still parses.
      fs.copyFileSync(path, path + ".agent-reflex.bak");
      fs.writeFileSync(path, text);
      const stripJsonc = (src) => {
        let out = "", i = 0, inString = false;
        while (i < src.length) {
          const c = src[i];
          if (inString) {
            out += c;
            if (c === "\\") { out += src[i + 1] ?? ""; i += 2; continue; }
            if (c === "\"") inString = false;
            i += 1;
            continue;
          }
          if (c === "\"") { inString = true; out += c; i += 1; continue; }
          if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i += 1; continue; }
          if (c === "/" && src[i + 1] === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1; i += 2; continue; }
          out += c;
          i += 1;
        }
        return out.replace(/,\s*([\]}])/g, "$1");
      };
      try {
        JSON.parse(stripJsonc(fs.readFileSync(path, "utf8")));
      } catch (error) {
        fs.copyFileSync(path + ".agent-reflex.bak", path);
        console.error(`${process.env.MSG_ERROR_PREFIX}Merged config failed validation (${error.message}) — original restored, backup kept at ${path}.agent-reflex.bak`);
        process.exit(1);
      }
    }
    console.log(`${process.env.MSG_PREFIX}Plugin entry added to ${path || "(new config file)"}`);
})().catch((error) => {
  console.error(`${process.env.MSG_ERROR_PREFIX}${(error && error.message) || error}`);
  process.exit(1);
});
  '
}

manual_entry() {
  local entry_package="${1:-$LEGACY_PACKAGE}"
  # Optional fields are built separately and printed with %b so their \n
  # escapes are honored; printf arguments do not interpret escape sequences.
  local opt_api="" opt_fallback="" opt_debug="" opt_user_memory=""
  [ -n "$apiKey" ] && opt_api=',\n      "apiKey": "'"$apiKey"'"'
  [ -n "$fallbackModel" ] && opt_fallback=',\n      "fallbackModel": "'"$fallbackModel"'"'
  [ -n "$debugLog" ] && opt_debug=',\n      "debugLog": "'"$debugLog"'"'
  [ -n "$userMemoryPath" ] && opt_user_memory=',\n      "userMemoryPath": "'"$userMemoryPath"'"'
  echo
  warn "The classifier options must be added by hand. Edit the ${BOLD}\"plugins\"${RESET}"
  echo "array in ${DIM}${CONFIG_FILE:-$CONFIG_DIR/opencode.json}${RESET} and give the plugin entry"
  echo "(its ${BOLD}\"package\"${RESET} is ${BOLD}$entry_package${RESET}) these options:"
  echo
  printf '%s  {\n    "package": "%s",\n    "options": {\n      "provider": "%s",\n      "baseURL": "%s",\n      "model": "%s"%b%b%b%b\n    }\n  }\n%s' \
    "$CYAN" "$entry_package" "$provider" "$baseURL" "$model" "$opt_api" "$opt_fallback" "$opt_debug" "$opt_user_memory" "$RESET"
  echo
  msg "Then restart OpenCode ${BOLD}(opencode service restart)${RESET} to load the plugin."
}

merged=0
package_installed=0
legacy_path=0
if have_cli opencode; then
  if [ -n "$JS_RUNTIME" ] && [ "$(plugin_cli_form)" != "" ]; then
    cli_output=""
    if cli_output=$(install_plugin_package); then
      echo "$cli_output" | sed 's/^/  /'
      if [ -z "$CONFIG_FILE" ]; then
        CONFIG_FILE="$CONFIG_DIR/opencode.json"
      fi
      if spec_file="$(find_spec_config)" && [ -n "$spec_file" ]; then
        CONFIG_FILE="$spec_file"
      fi
      if PLUGIN_PACKAGE="$PLUGIN_SPEC" CONFIG_FILE="$CONFIG_FILE" \
        PLUGIN_PROVIDER="$provider" PLUGIN_BASEURL="$baseURL" \
        PLUGIN_MODEL="$model" PLUGIN_API_KEY="$apiKey" \
        PLUGIN_FALLBACK_MODEL="$fallbackModel" PLUGIN_DEBUG_LOG="$debugLog" \
        PLUGIN_USER_MEMORY_PATH="$userMemoryPath" \
        MSG_PREFIX="${BOLD}${CYAN}[agent-reflex]${RESET}: " \
        MSG_ERROR_PREFIX="${BOLD}${RED}[agent-reflex]${RESET}: " merge_entry; then
        package_installed=1
      fi
    else
      warn "The plugin package could not be installed through the opencode CLI —"
      warn "not on the network yet, or an older CLI without the standard plugin command."
      warn "Falling back to the local-copy install."
    fi
  fi
  if [ "$package_installed" = 0 ]; then
    # Legacy fallback: local plugin copy + a "./plugins/reflex" entry.
    legacy_path=1
    update_files
    if [ -n "$JS_RUNTIME" ]; then
      if [ -z "$CONFIG_FILE" ]; then
        CONFIG_FILE="$CONFIG_DIR/opencode.json"
      fi
      if CONFIG_FILE="$CONFIG_FILE" make_entry; then
        merged=1
      fi
    else
      echo
      warn "No JS runtime found (bun, node or deno) — plugin files are installed,"
      echo "but the config entry could not be merged automatically."
    fi
  fi

  if [ "$package_installed" = 1 ]; then
    echo
    msg "${BOLD}${GREEN}Installed through the opencode CLI (standard plugin package).${RESET}"
    msg "${DIM}Most workflow features use an embeddings endpoint; configure the \"embeddings\" option if it is not set.${RESET}"
    msg "Restart OpenCode ${BOLD}(opencode service restart)${RESET} to load the plugin."
  elif [ "$merged" = 1 ]; then
    echo
    msg "${BOLD}${GREEN}Installed (local-copy fallback).${RESET} Restart OpenCode ${BOLD}(opencode service restart)${RESET} to load the plugin."
    msg "${DIM}Most workflow features use an embeddings endpoint; configure the \"embeddings\" option if it is not set.${RESET}"
  else
    if [ "${legacy_path:-0}" = 1 ]; then
      manual_entry "$LEGACY_PACKAGE"
    else
      manual_entry "$PLUGIN_SPEC"
    fi
  fi
else
  # No OpenCode on this machine: only the skill was installed above.
  echo
  msg "${BOLD}${GREEN}Installed the skill.${RESET}"
fi
