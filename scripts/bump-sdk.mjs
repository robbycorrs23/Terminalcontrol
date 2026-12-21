// Nightly Agent SDK bump (run by .github/workflows/sdk-update.yml).
//
// Chat panes run the Claude Code CLI that ships INSIDE
// @anthropic-ai/claude-agent-sdk, so FleetView's chat view is exactly as old as
// the SDK pinned in package-lock.json. It once sat 35 releases behind the
// terminal CLI (which updates itself) and missed a run of image fixes. This
// keeps it current: CI bumps, checks, and pushes to main; every machine's
// auto-update then pulls it once its panes are idle.
//
//   node scripts/bump-sdk.mjs          → bump if a newer, settled version exists
//   node scripts/bump-sdk.mjs --check  → only verify the installed SDK (no bump)
//
// Prints `bumped=<version>` on stdout (for the workflow) when it changed
// anything. Exits non-zero if the installed SDK fails the API check — the
// workflow then pushes nothing.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PKG = "@anthropic-ai/claude-agent-sdk";
// Only take a release that has been out this long: a broken release is usually
// replaced within hours, and it's better to land a day late than to land that.
const MIN_AGE_MS = 24 * 60 * 60 * 1000;

// Every Query method FleetView calls (claude-driver.js, usage.js). A rename
// would otherwise only surface as a dead feature in a running chat pane.
const QUERY_METHODS = [
  "interrupt",
  "setModel",
  "setPermissionMode",
  "stopTask",
  "rewindFiles",
  "getContextUsage",
  "supportedCommands",
  "supportedModels",
  "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET",
];

const npm = (args) => execFileSync("npm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const installed = () => JSON.parse(readFileSync(`node_modules/${PKG}/package.json`, "utf8")).version;

const cmp = (a, b) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
};

/** Newest plain x.y.z release published at least MIN_AGE_MS ago. */
function settledLatest() {
  const times = JSON.parse(npm(["view", PKG, "time", "--json"]));
  const now = Date.now();
  return Object.entries(times)
    .filter(([v, t]) => /^\d+\.\d+\.\d+$/.test(v) && now - Date.parse(t) >= MIN_AGE_MS)
    .map(([v]) => v)
    .sort(cmp)
    .pop();
}

/**
 * Spawn a Query (no prompt is ever sent, so no auth or tokens are needed) and
 * check every method we rely on is on it. Run in a child process so a fresh
 * install is what gets imported.
 */
function checkApi() {
  const src = `
    import { query } from ${JSON.stringify(PKG)};
    const ac = new AbortController();
    const q = query({ prompt: (async function* () { await new Promise(() => {}); })(), options: { abortController: ac } });
    const missing = ${JSON.stringify(QUERY_METHODS)}.filter((m) => typeof q[m] !== "function");
    ac.abort();
    if (missing.length) { console.error("SDK is missing: " + missing.join(", ")); process.exit(1); }
    process.exit(0);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", src], { stdio: "inherit", timeout: 60000 });
}

/** The lockfile must carry the new version for EVERY platform's CLI binary. */
function checkLockfile(version) {
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const stale = Object.entries(lock.packages || {})
    .filter(([k]) => k.startsWith(`node_modules/${PKG}`))
    .filter(([, v]) => v.version !== version)
    .map(([k, v]) => `${k}@${v.version}`);
  if (stale.length) throw new Error(`lockfile not fully bumped: ${stale.join(", ")}`);
}

if (process.argv.includes("--check")) {
  checkApi();
  console.error(`${PKG}@${installed()}: API ok`);
  process.exit(0);
}

const current = installed();
const target = settledLatest();
if (!target || cmp(target, current) <= 0) {
  console.error(`${PKG}: ${current} is current (newest settled: ${target || "none"})`);
  process.exit(0);
}
console.error(`${PKG}: ${current} → ${target}`);
npm(["install", `${PKG}@^${target}`, "--no-audit", "--no-fund"]);
if (installed() !== target) throw new Error(`installed ${installed()}, expected ${target}`);
checkLockfile(target);
checkApi();
console.log(`bumped=${target}`);
