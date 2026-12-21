import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { npmCli } from "./self-check.js";
import { supervised } from "./auto-update.js";

/**
 * Keep the Codex CLI current, overnight, while nothing is running.
 *
 * `claude` updates itself; `codex` (installed with `npm install -g
 * @openai/codex`) never does, and one machine sat 32 releases behind. FleetView
 * already knows when the fleet is idle, so it does the update:
 *
 *  - Between NIGHT_START and NIGHT_END local time, at most once a day — or,
 *    if the machine slept through several nights, whenever it next goes idle.
 *  - Only after every pane has been idle IDLE_MS (same rule as auto-update.js).
 *  - Only a release that has been out MIN_AGE_MS (a bad release is usually
 *    replaced within hours).
 *  - Only a global npm install, via the npm next to the running node. A codex
 *    from somewhere else (Homebrew cask, a binary) is left alone and said so.
 *    An npm that needs sudo for -g fails once per day and says so.
 *  - Running codex processes keep their already-loaded binary; new panes get
 *    the new one.
 *
 * Only under the auto-start service, like auto-update. FLEET_AUTO_CLI_UPDATE=0
 * turns it off. State: ~/.fleetview/cli-update.json, /api/version.cliUpdate.
 */

const STATE_FILE = join(homedir(), ".fleetview", "cli-update.json");
const PKG = "@openai/codex";
const NIGHT_START = 1; // 01:00 local
const NIGHT_END = 6; // until 06:00
const DAY_MS = 24 * 60 * 60 * 1000;
const CATCH_UP_MS = 3 * DAY_MS; // missed this long → any idle time will do
const MIN_AGE_MS = DAY_MS;
const IDLE_MS = 2 * 60 * 1000;

function run(cmd, args, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout).trim(), err: String(stderr || err?.message || "").trim() })
    );
  });
}

const cmp = (a, b) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
};

/** Newest plain x.y.z published at least `minAge` ago, from `npm view <pkg> time --json`. */
export function settledLatest(times, now = Date.now(), minAge = MIN_AGE_MS) {
  return Object.entries(times || {})
    .filter(([v, t]) => /^\d+\.\d+\.\d+$/.test(v) && now - Date.parse(t) >= minAge)
    .map(([v]) => v)
    .sort(cmp)
    .pop();
}

/** Is it time to try? Pure, for testing. */
export function due(now, lastAttempt) {
  const since = now - (lastAttempt || 0);
  if (since >= CATCH_UP_MS) return true;
  const h = new Date(now).getHours();
  return h >= NIGHT_START && h < NIGHT_END && since >= DAY_MS - 6 * 60 * 60 * 1000; // once per night
}

/** One update attempt. `npm` is (args, timeout) => run result. Returns { status, detail }. */
export async function updateCodex(npm) {
  const root = await npm(["root", "-g"], 30000);
  if (!root.ok) return { status: "error", detail: `npm root -g failed: ${root.err.split("\n")[0]}` };
  const pkgJson = join(root.out, PKG, "package.json");
  if (!existsSync(pkgJson)) return { status: "skipped", detail: "codex isn't a global npm install here" };
  const have = JSON.parse(readFileSync(pkgJson, "utf8")).version;
  const view = await npm(["view", PKG, "time", "--json"], 60000);
  if (!view.ok) return { status: "error", detail: `npm view failed: ${view.err.split("\n")[0]}` };
  let target;
  try {
    target = settledLatest(JSON.parse(view.out));
  } catch {
    return { status: "error", detail: "npm view returned unreadable JSON" };
  }
  if (!target || cmp(target, have) <= 0) return { status: "up-to-date", detail: `codex ${have}`, version: have };
  const inst = await npm(["install", "-g", `${PKG}@${target}`, "--no-audit", "--no-fund"], 10 * 60 * 1000);
  if (!inst.ok) {
    const line = inst.err.split("\n").find((l) => /EACCES|ERR!/.test(l)) || inst.err.split("\n")[0];
    return { status: "error", detail: `npm install -g failed: ${line}` };
  }
  const now = JSON.parse(readFileSync(pkgJson, "utf8")).version;
  if (now !== target) return { status: "error", detail: `installed ${now}, expected ${target}` };
  return { status: "updated", detail: `codex ${have} → ${target}`, version: target };
}

/**
 * @param {object} o
 * @param {() => boolean} o.isIdle   true when no pane is working / waiting on you
 */
export function startCliUpdate({ isIdle, env = process.env }) {
  let state = { enabled: false, status: "off", detail: "", lastAttempt: 0, lastUpdated: 0 };
  try {
    state = { ...state, ...JSON.parse(readFileSync(STATE_FILE, "utf8")) };
  } catch {}
  const save = () => {
    try {
      mkdirSync(dirname(STATE_FILE), { recursive: true });
      writeFileSync(STATE_FILE + ".tmp", JSON.stringify(state, null, 2));
      renameSync(STATE_FILE + ".tmp", STATE_FILE);
    } catch {}
  };
  state.enabled = false;
  if (env.FLEET_AUTO_CLI_UPDATE === "0") {
    state.detail = "turned off (FLEET_AUTO_CLI_UPDATE=0)";
    save();
    return { state };
  }
  if (!supervised(env)) {
    state.detail = "only runs as the auto-start service";
    save();
    return { state };
  }
  const cli = npmCli();
  if (!cli) {
    state.detail = "npm not found next to this node";
    save();
    return { state };
  }
  state.enabled = true;
  save();
  const npm = (args, timeout) => run(process.execPath, [cli, ...args], timeout);

  let idleSince = 0;
  let busy = false;
  async function tick() {
    if (busy || !due(Date.now(), state.lastAttempt)) return;
    if (!isIdle()) {
      idleSince = 0;
      return;
    }
    if (!idleSince) idleSince = Date.now();
    if (Date.now() - idleSince < IDLE_MS) return;
    busy = true;
    try {
      const r = await updateCodex(npm);
      state = { ...state, status: r.status, detail: r.detail, lastAttempt: Date.now() };
      if (r.status === "updated") state.lastUpdated = Date.now();
      save();
      if (r.status !== "up-to-date") console.log(`[fleetview] CLI update: ${r.detail}`);
    } catch (e) {
      state = { ...state, status: "error", detail: e.message, lastAttempt: Date.now() };
      save();
    } finally {
      busy = false;
    }
  }
  setInterval(() => void tick(), 60 * 1000).unref?.();
  return { state };
}
