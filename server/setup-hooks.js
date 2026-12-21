import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// Any hook command we install contains this token, so we can find and replace
// our own entries on re-run without disturbing the user's other hooks.
const MARKER = "FLEET_PANE_ID";

/**
 * The shell command Claude Code runs for the hook. It is guarded so it is a true
 * no-op in any shell that is NOT a FleetView terminal: $FLEET_PANE_ID is only set
 * for shells we spawn, so elsewhere the `[ -n ... ]` test fails and nothing runs.
 * Inside FleetView it POSTs to the local server, with the pane id and kind in the
 * QUERY STRING and Claude's own hook JSON forwarded verbatim as the body.
 *
 * Forwarding the body is what makes a terminal pane flippable into a chat pane:
 * that JSON carries `session_id`, the only channel by which a tmux-hosted
 * `claude` ever tells us which conversation it is running. Without it, a PTY
 * pane has no resumable id at all and can only ever be re-opened blank (see
 * pane-registry.js `flip`). `--max-time` is insurance: a hook that blocked on
 * stdin would stall Claude itself, not just us.
 *
 * The server still accepts the older body-only form (`{pane, kind}` with no
 * query string), so a `claude` session that is already running with the
 * previously-installed hook keeps working until it restarts.
 */
function hookCommand(kind) {
  return (
    '[ -n "$FLEET_PANE_ID" ] && ' +
    "curl -s --max-time 2 -X POST " +
    '"http://localhost:${FLEET_PORT:-4280}/hook?pane=$FLEET_PANE_ID&kind=' +
    kind +
    '" ' +
    "-H 'content-type: application/json' --data-binary @- >/dev/null 2>&1 || true"
  );
}

/**
 * UserPromptSubmit hook: Claude puts the submitted prompt on stdin as JSON, so we
 * forward stdin verbatim and let the server pull out `.prompt` (and `.session_id`
 * — see hookCommand above). The pane id rides in the query string. Guarded so
 * it's a no-op outside FleetView terminals.
 */
function promptHookCommand() {
  return (
    '[ -n "$FLEET_PANE_ID" ] && ' +
    'curl -s -X POST ' +
    '"http://localhost:${FLEET_PORT:-4280}/hook/prompt?pane=$FLEET_PANE_ID" ' +
    "-H 'content-type: application/json' --data-binary @- >/dev/null 2>&1 || true"
  );
}

/**
 * Idempotently merge the Notification (needs-you) and Stop (turn-finished) hooks
 * into <configDir>/settings.json. Safe to run every server start: it strips any
 * previously-installed FleetView hooks first, then re-adds the current ones, and
 * never touches unrelated hooks or settings.
 *
 * `configDir` defaults to `~/.claude`, but any `claude` process launched with
 * `CLAUDE_CONFIG_DIR` pointed elsewhere (e.g. the "claude (work)" picker option,
 * which uses `~/.claude-work` to keep a second account's login separate) reads
 * its settings.json from THAT directory instead — so it needs its own copy of
 * these hooks, or that account's terminals never get attention notifications.
 */
/**
 * Interrupt (2.1.335) and StopFailure are newer hook events. An older `claude`
 * that finds an event it doesn't know in settings.json reports the file as
 * invalid, so they are only installed when the `claude` on PATH is new enough.
 * Checked once per process; unknown version → leave them out.
 */
const TURN_END_HOOKS_MIN = [2, 1, 335];
let turnEndHooksOk;
export function supportsTurnEndHooks() {
  if (turnEndHooksOk !== undefined) return turnEndHooksOk;
  turnEndHooksOk = false;
  try {
    const r = spawnSync("claude", ["--version"], { encoding: "utf8", timeout: 10000 });
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(r.stdout || "");
    if (m) {
      const v = m.slice(1, 4).map(Number);
      const i = v.findIndex((n, k) => n !== TURN_END_HOOKS_MIN[k]);
      turnEndHooksOk = i === -1 || v[i] > TURN_END_HOOKS_MIN[i];
    }
  } catch {}
  return turnEndHooksOk;
}

export function ensureHooks(port = 4280, configDir = join(os.homedir(), ".claude"), { turnEnd = supportsTurnEndHooks() } = {}) {
  const dir = configDir;
  const file = join(dir, "settings.json");

  let settings = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      console.warn(
        "[fleetview] ~/.claude/settings.json is not valid JSON; skipping hook install."
      );
      return;
    }
  }

  settings.hooks = settings.hooks || {};
  // Interrupt → the turn was stopped (Esc, Ctrl+C, a denied permission);
  // StopFailure → an API error ended it (rate limit, overload…). Without them a
  // terminal pane only ever heard "working" and "done", so a stopped turn sat
  // "working" until the output-idle timer gave up, and a failed one read as a
  // normal finish. The server turns both into the "aborted" (cut off) state
  // chat panes already have. When unsupported they're stripped, not added.
  const events = { Notification: "question", Stop: "done", Interrupt: "interrupt", StopFailure: "failed" };
  const optional = new Set(["Interrupt", "StopFailure"]);
  for (const [event, kind] of Object.entries(events)) {
    if (optional.has(event) && !turnEnd) {
      const kept = (settings.hooks[event] || []).filter((g) => !JSON.stringify(g).includes(MARKER));
      if (kept.length) settings.hooks[event] = kept;
      else delete settings.hooks[event];
      continue;
    }
    const existing = settings.hooks[event] || [];
    // Drop our own previously-installed groups, keep everything else.
    const kept = existing.filter((g) => !JSON.stringify(g).includes(MARKER));
    kept.push({ hooks: [{ type: "command", command: hookCommand(kind) }] });
    settings.hooks[event] = kept;
  }

  // UserPromptSubmit uses a different command (forwards the prompt), same
  // strip-our-own-then-re-add idempotency.
  {
    const existing = settings.hooks.UserPromptSubmit || [];
    const kept = existing.filter((g) => !JSON.stringify(g).includes(MARKER));
    kept.push({ hooks: [{ type: "command", command: promptHookCommand() }] });
    settings.hooks.UserPromptSubmit = kept;
  }

  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2));
  console.log(
    `[fleetview] NOTE: updated ${file} with ${turnEnd ? 5 : 3} hooks\n` +
      `           (Notification / Stop / UserPromptSubmit${turnEnd ? " / Interrupt / StopFailure" : ""}). They are guarded and a\n` +
      "           no-op outside FleetView terminals. To remove them, see the README\n" +
      "           section \"Removing the hooks\"."
  );
}

// Allow `npm run setup` / `node server/setup-hooks.js` to install standalone.
const invokedDirectly =
  process.argv[1] &&
  fileURLToPath(import.meta.url) ===
    join(dirname(fileURLToPath(import.meta.url)), "setup-hooks.js") &&
  process.argv[1].endsWith("setup-hooks.js");
if (invokedDirectly) {
  ensureHooks(Number(process.env.FLEET_PORT) || 4280);
}
