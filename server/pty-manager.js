import * as pty from "node-pty";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { defaultAgentCmd } from "./machine-config.js";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";

const SHELL =
  process.env.SHELL ||
  (process.platform === "win32" ? "powershell.exe" : "/bin/zsh");

// How much recent terminal output to retain per pane so a reconnecting browser
// can repaint the screen (scrollback) without the live process noticing.
const SCROLLBACK = 256 * 1024;

// --- "this pane is working" detection ------------------------------------
// A pane counts as working from two independent signals, OR'd together:
//   1. hooks — the agent's UserPromptSubmit says "a turn just started"; its
//      Stop/Notification hook (setAttention) says it ended. Exact, but only
//      exists for claude/codex panes whose hooks actually fire.
//   2. output — bytes on the PTY. Agents redraw a spinner while they think, and
//      builds/tests stream, so "produced output recently" is a good proxy; an
//      idle shell prompt emits nothing at all. Covers plain shells and panes
//      whose hooks never fired (untrusted Codex hooks, post-restart, …).
// A single sweep timer (not one timer per pane) demotes panes that have gone
// quiet, so the cost is O(panes) every WORK_SWEEP_MS regardless of throughput.
const WORK_IDLE_MS = 900; // silence this long ⇒ not working (output signal)
const WORK_SWEEP_MS = 300; // how often we look for panes that went quiet

// Terminal-identity *queries* that programs (claude, tmux) emit to ask "what
// terminal is this?": Device Attributes (CSI c / > c / = c), XTVERSION (CSI > q),
// DSR cursor/status reports (CSI n), DECRQM mode queries (CSI $ p), and OSC
// color queries (payload ending in ";?"). They end up in pane.buffer, and if
// replayed verbatim on (re)attach, xterm.js in the browser answers each one
// AGAIN — and those answers get forwarded to the live shell as if typed,
// echoing junk like "1;2c0;276;0c" at the prompt. History never needs to
// re-ask, so strip queries from the replay. Responses (e.g. CSI ? 1;2 c) are
// inert to xterm.js and are left alone.
const TERM_QUERY_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\[(?:[0-9;]*c|=[0-9;]*c|>[0-9;]*[cq]|[0-9;]*n|\?[0-9;]*n|\??[0-9;]*\$p)|\x1b\][0-9;]*;\?(?:\x07|\x1b\\)/g;

export function stripTermQueries(s) {
  return s.replace(TERM_QUERY_RE, "");
}

// Find a usable tmux. When present, shells run *inside* tmux so they survive the
// FleetView server restarting/crashing — we just reattach. Without tmux we fall
// back to spawning shells directly (they die with the server, as before).
function findTmux() {
  for (const c of ["tmux", "/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]) {
    try {
      execFileSync(c, ["-V"], { stdio: "ignore" });
      return c;
    } catch {}
  }
  return null;
}

/**
 * Owns the terminals. With tmux, each pane is a detached tmux session named
 * `fleet_<id>`; the pane's pty is a `tmux attach` bridge to it. Pane metadata is
 * persisted so that on restart we reattach to any sessions still alive.
 *
 * A pane is either **active** (live tmux session + bridge pty) or **dormant**
 * (metadata kept, no bridge — recoverable via `respawn`). Panes become dormant
 * when their tmux session vanishes unexpectedly (e.g. the tmux server is torn
 * down across a long system sleep) or when a layout "Replace" sets them aside.
 * This is deliberate: losing a pane's metadata means losing the ability to bring
 * the terminal back, so we never silently drop a pane the user didn't close.
 *
 * Emits:
 *   "attention" (paneId, kind)
 *   "exit"      (paneId, session)            — pane closed for good (user × )
 *   "died"      (paneId, session, info)      — pane became dormant (recoverable)
 */
export class PtyManager extends EventEmitter {
  constructor(port, stateFile) {
    super();
    this.port = port;
    this.panes = new Map();
    this.dormant = new Map();
    this.seq = 0;
    this.stateFile = stateFile;
    this.tmuxBin = findTmux();
    this.tmux = !!this.tmuxBin;

    // Keep the tmux server's socket on a STABLE path under the user's home, not
    // the default one in /tmp. macOS periodically sweeps /tmp and wipes it on
    // some power transitions, which would orphan/kill the tmux server and take
    // every terminal with it — exactly the failure dormant panes recover from.
    this.sock = null;
    if (this.tmux) {
      const dir = join(os.homedir(), ".fleetview");
      try {
        mkdirSync(dir, { recursive: true });
      } catch {}
      this.sock = join(dir, `tmux-${port}.sock`);
      this._initTmuxGlobals();
      this._restore();
    }

    // Demote panes whose output has gone quiet (see WORK_IDLE_MS). unref'd so a
    // throwaway test script that builds a PtyManager still exits on its own.
    this._workSweep = setInterval(() => this._sweepWork(), WORK_SWEEP_MS);
    this._workSweep.unref?.();
  }

  // Prefix tmux args with a socket so the invocation targets the right server.
  // New panes use the stable socket (`this.sock`); panes restored from a prior
  // run keep whatever socket they were created on (a legacy `null` = tmux's
  // default /tmp socket), so an upgrade reattaches old sessions instead of
  // abandoning them. Without tmux this is never called.
  _tx(args, sock = this.sock) {
    return sock ? ["-S", sock, ...args] : args;
  }

  _hasSession(id, sock = this.sock) {
    if (!this.tmux) return false;
    return (
      spawnSync(this.tmuxBin, this._tx(["has-session", "-t", "fleet_" + id], sock), { stdio: "ignore" })
        .status === 0
    );
  }

  /**
   * Force tmux to re-emit the pane's authoritative current screen to its attached
   * client (our pty bridge). When a browser reconnects to a still-running server it
   * just re-hooks the existing pty buffer — tmux never sees a new attach, so a
   * full-screen TUI (Claude) that paints only via cursor moves would leave the box
   * blank until the next output. The raw `pane.buffer` replay can't reliably rebuild
   * that screen (sliced escape sequences / alternate-screen state), so we ask tmux
   * to repaint. No-op without tmux — a plain shell's buffer replay is enough.
   */
  _forceRedraw(pane) {
    if (!this.tmux || !pane || !pane.pty) return;
    try {
      const r = spawnSync(
        this.tmuxBin,
        this._tx(["list-clients", "-t", "fleet_" + pane.id, "-F", "#{client_tty}"], pane.sock),
        { stdio: ["ignore", "pipe", "ignore"] }
      );
      const tty = String(r.stdout || "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)[0];
      if (!tty) return;
      spawnSync(this.tmuxBin, this._tx(["refresh-client", "-t", tty], pane.sock), { stdio: "ignore" });
    } catch {}
  }

  // Block synchronously without burning CPU (constructor-time only).
  _sleepSync(ms) {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
      const end = Date.now() + ms;
      while (Date.now() < end) {}
    }
  }

  /**
   * Liveness check used during restore. A single has-session can transiently
   * fail right after the tmux server (re)starts or while many clients are
   * detaching at once — concluding "dead" then would wrongly demote a live
   * terminal to dormant. So we retry, but ONLY when the failure looks like the
   * server isn't reachable yet; a clean "can't find session" (server answered,
   * session genuinely absent) returns dead immediately, keeping startup fast.
   */
  _aliveAtRestore(id, sock) {
    if (!this.tmux) return false;
    const tries = 5;
    for (let i = 0; i < tries; i++) {
      const r = spawnSync(this.tmuxBin, this._tx(["has-session", "-t", "fleet_" + id], sock), { stdio: "pipe" });
      if (r.status === 0) return true;
      const err = (r.stderr || "").toString().toLowerCase();
      const serverUnreachable =
        !!r.error || err === "" || err.includes("no server") || err.includes("error connecting") || err.includes("no such file");
      if (!serverUnreachable) return false; // server answered: session is really gone
      if (i < tries - 1) this._sleepSync(200);
    }
    return false;
  }

  // ---- persistence + restore -------------------------------------------
  _persistState() {
    if (!this.stateFile) return;
    const dump = (p, dormant) => ({
      id: p.id,
      session: p.session,
      order: p.order,
      cwd: p.cwd,
      cmd: p.cmd,
      followUp: p.followUp,
      lastInput: p.lastInput || "",
      color: p.color || "",
      name: p.name || "",
      createdAt: p.createdAt,
      lastActiveAt: p.lastActiveAt || null,
      sdkSessionId: p.sdkSessionId || null,
      agentMode: p.agentMode || "",
      sock: p.sock ?? null,
      dormant,
      sessionAlive: dormant ? !!p.sessionAlive : undefined,
    });
    const data = [
      ...[...this.panes.values()].map((p) => dump(p, false)),
      ...[...this.dormant.values()].map((p) => dump(p, true)),
    ];
    try {
      writeFileSync(this.stateFile, JSON.stringify(data, null, 2));
    } catch (e) {
      console.warn(`[fleetview] could not write ${this.stateFile}: ${e.message}`);
    }
  }

  _blankPane(m) {
    return {
      id: m.id,
      cwd: m.cwd,
      cmd: m.cmd,
      session: m.session || null,
      order: m.order ?? this.seq,
      // Pre-upgrade entries have no `sock` → null = tmux's default socket, where
      // sessions from the old code still live, so we can reattach them.
      sock: m.sock !== undefined ? m.sock : null,
      pty: null,
      buffer: "",
      clients: new Set(),
      attention: { waiting: false, kind: null },
      work: { hook: false, out: false, last: 0, active: false },
      followUp: !!m.followUp,
      lastInput: m.lastInput || "",
      color: m.color || "",
      name: m.name || "",
      createdAt: m.createdAt || Date.now(),
      lastActiveAt: m.lastActiveAt || null,
      sdkSessionId: m.sdkSessionId || null,
      agentMode: m.agentMode || "",
      sessionAlive: false,
      _intentional: false,
    };
  }

  _restore() {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    let saved;
    try {
      saved = JSON.parse(readFileSync(this.stateFile, "utf8"));
    } catch (e) {
      console.warn(`[fleetview] could not read ${this.stateFile} (${e.message}); starting with no restored terminals.`);
      return;
    }
    if (!Array.isArray(saved)) {
      console.warn(`[fleetview] ${this.stateFile} is not an array; ignoring it.`);
      return;
    }
    let restored = 0;
    let dormant = 0;
    for (const m of saved) {
      const pane = this._blankPane(m);
      if (pane.order >= this.seq) this.seq = pane.order + 1;
      const alive = this._aliveAtRestore(m.id, pane.sock);

      if (m.dormant) {
        // Was already set aside / dead. Keep it dormant; just re-check liveness.
        pane.sessionAlive = alive;
        this.dormant.set(pane.id, pane);
        dormant++;
        continue;
      }
      if (alive) {
        this._bridge(pane);
        this.panes.set(pane.id, pane);
        restored++;
      } else {
        // Its tmux session is gone — DON'T drop it (that loses the only way to
        // bring the terminal back). Keep it dormant so the UI can offer respawn.
        pane.sessionAlive = false;
        this.dormant.set(pane.id, pane);
        dormant++;
      }
    }
    if (restored || dormant)
      console.log(
        `[fleetview] reattached ${restored} terminal(s); ${dormant} dormant (recoverable) from a prior run.`
      );
    this._persistState();
  }

  // ---- the pty that bridges xterm <-> the shell ------------------------
  _bridge(pane) {
    const env = {
      ...process.env,
      FLEET_PANE_ID: pane.id,
      FLEET_PORT: String(this.port),
      TERM: "xterm-256color",
    };
    const term = this.tmux
      ? pty.spawn(this.tmuxBin, this._tx(["attach-session", "-t", "fleet_" + pane.id], pane.sock), {
          name: "xterm-256color",
          cols: 80,
          rows: 24,
          env,
        })
      : pty.spawn(SHELL, ["-l"], {
          name: "xterm-256color",
          cwd: pane.cwd,
          cols: 80,
          rows: 24,
          env,
        });
    pane.pty = term;
    term.onData((d) => {
      pane.buffer = (pane.buffer + d).slice(-SCROLLBACK);
      pane.work.last = Date.now();
      if (!pane.work.out) {
        pane.work.out = true;
        this._syncWork(pane);
      }
      for (const ws of pane.clients) safeSend(ws, { t: "d", d });
    });
    term.onExit(() => {
      // An intentional teardown (× close, or set-aside on Replace) has already
      // moved this pane to its final home — don't touch it again here.
      if (pane._intentional) return;
      // Unexpected: the bridge died because the tmux session vanished (server
      // torn down, `exit` typed, etc). Keep the pane as dormant so the user can
      // bring it back instead of silently losing it.
      this.panes.delete(pane.id);
      pane.pty = null;
      pane.clients = new Set();
      pane.buffer = "";
      pane.work = { hook: false, out: false, last: 0, active: false };
      pane.sessionAlive = this._hasSession(pane.id, pane.sock);
      this.dormant.set(pane.id, pane);
      this._persistState();
      this.emit("died", pane.id, pane.session, this._dormantInfo(pane));
    });
  }

  _newTmuxSession(id, dir, sock = this.sock) {
    const name = "fleet_" + id;
    // Detached session running the login shell, in the chosen dir, with the
    // FLEET_* breadcrumbs the Claude Code hooks read. `-e` sets the session env.
    spawnSync(
      this.tmuxBin,
      this._tx([
        "new-session", "-d", "-s", name, "-x", "220", "-y", "50", "-c", dir,
        "-e", "FLEET_PANE_ID=" + id, "-e", "FLEET_PORT=" + this.port,
      ], sock),
      { stdio: "ignore" }
    );
    // Make it transparent: no status bar, no prefix key stealing input.
    //
    // `mouse on` is what makes the SCROLL WHEEL work, and it is not optional
    // polish. tmux keeps the outer terminal in the alternate screen and
    // repaints in place, so xterm.js's own 5000-line scrollback stays empty and
    // the real history lives in tmux. With mouse off, xterm sees an alt buffer
    // with no mouse tracking and falls back to "alternate scroll mode":
    // wheel-up becomes cursor-up, which Claude Code's prompt reads as "cycle
    // back through my previous inputs" — you scroll and your own prompts fly
    // past instead of the output. With mouse on, tmux enables mouse reporting,
    // xterm forwards the wheel as mouse events, and tmux scrolls its own
    // history (auto-entering copy-mode) like a normal terminal.
    //
    // Tradeoff: tmux now owns click-drag, so a plain drag no longer makes a
    // native browser text selection. Shift-drag still does (xterm.js bypasses
    // mouse reporting while Shift is held) — the standard escape hatch.
    for (const opt of [["status", "off"], ["prefix", "None"], ["prefix2", "None"], ["mouse", "on"]]) {
      spawnSync(this.tmuxBin, this._tx(["set-option", "-t", name, ...opt], sock), { stdio: "ignore" });
    }
  }

  /**
   * Set the global tmux options every FleetView session should inherit, in ONE
   * invocation, against a throwaway session.
   *
   * The obvious spelling — `start-server` followed by `set-option -g ...` —
   * silently does nothing, which is what it used to do here: tmux's `exit-empty`
   * defaults to ON, so a server with no sessions exits the instant `start-server`
   * returns, and every following `set-option` dies with "no server running"
   * straight into `stdio: "ignore"`. So the first option below is `exit-empty
   * off`, set while a real session is holding the server open; after that the
   * server survives empty and keeps the rest.
   *
   * The ordering also matters for `history-limit`: tmux fixes a pane's history
   * size when the PANE IS CREATED, so setting it globally after a session exists
   * is too late for that session. It has to be in place before any fleet_* session
   * is spawned, which is exactly what this does. (2000, tmux's default, is only a
   * couple of screens of a chatty agent.)
   *
   * Idempotent: safe to re-run on every server start, whether or not a tmux
   * server with live fleet sessions is already up.
   */
  _initTmuxGlobals() {
    const init = "__fleetview_init__";
    spawnSync(
      this.tmuxBin,
      this._tx([
        "new-session", "-d", "-s", init, "-x", "80", "-y", "24",
        ";", "set-option", "-g", "exit-empty", "off",
        ";", "set-option", "-g", "history-limit", "10000",
        // Snappy Esc for TUIs like Claude Code — an Esc that waits to see if it
        // was really an escape sequence feels broken in an agent's prompt.
        ";", "set-option", "-g", "escape-time", "10",
        ";", "kill-session", "-t", init,
      ]),
      { stdio: "ignore" }
    );
  }

  _runStartup(pane) {
    if (!pane.cmd) return;
    setTimeout(() => {
      if (this.tmux) {
        spawnSync(this.tmuxBin, this._tx(["send-keys", "-t", "fleet_" + pane.id, pane.cmd, "Enter"], pane.sock), { stdio: "ignore" });
      } else {
        try {
          pane.pty.write(pane.cmd + "\r");
        } catch {}
      }
    }, 350);
  }

  create({ cwd, cmd, session, order, sdkSessionId: resumeId, agentMode } = {}) {
    const id = randomUUID().slice(0, 8);
    const home = os.homedir();
    const dir = cwd && String(cwd).trim() ? String(cwd).replace(/^~/, home) : home;
    // undefined = caller expressed no preference, so use whichever agent this
    // MACHINE offers first (~/.fleetview/machine.json). An explicit "" still
    // means a plain shell. Note a terminal pane types this into a shell, so an
    // account like `claude-work` needs a matching PATH wrapper.
    const startup = cmd === undefined ? defaultAgentCmd() : cmd;

    const pane = {
      id,
      cwd: dir,
      cmd: startup,
      session: session || null,
      order: order ?? this.seq++,
      // The Claude Code session id this shell's agent is running under, learned
      // from the hooks (see setLastInput/setSdkSessionId and setup-hooks.js) —
      // NOT something we can know at spawn time. It is what lets this pane be
      // flipped into a chat pane that resumes the same conversation
      // (pane-registry.js `flip`). null for a plain shell, or before the agent
      // inside has phoned home once.
      sdkSessionId: resumeId || null,
      // Terminal panes have no permission-mode UI of their own — this is purely
      // a stash so that flipping chat → terminal → chat comes back at the mode
      // you were running at, instead of silently resetting to Ask.
      agentMode: agentMode || "",
      pty: null,
      buffer: "",
      clients: new Set(),
      attention: { waiting: false, kind: null },
      work: { hook: false, out: false, last: 0, active: false },
      followUp: false,
      lastInput: "",
      color: "",
      name: "",
      createdAt: Date.now(),
      sock: this.sock, // new sessions always live on the stable socket
      sessionAlive: false,
      _intentional: false,
    };

    if (this.tmux) this._newTmuxSession(id, dir, this.sock);
    this._bridge(pane);
    this.panes.set(id, pane);
    this._runStartup(pane);
    this._persistState();
    return pane;
  }

  /**
   * Bring a dormant pane back. If its tmux session is still alive (it was set
   * aside, not killed) we just re-attach — the Claude session and its full state
   * are preserved. If the session is gone we spawn a fresh one in the same folder
   * and re-run its command.
   */
  respawn(id) {
    const pane = this.dormant.get(id);
    if (!pane) return null;
    const alive = this._hasSession(id, pane.sock);
    const fresh = this.tmux && !alive;
    if (fresh) {
      // A dead session is recreated on the stable socket — migrating it forward
      // off any legacy default-socket location it used to live on.
      pane.sock = this.sock;
      this._newTmuxSession(id, pane.cwd, this.sock);
    }

    pane._intentional = false;
    pane.pty = null;
    pane.buffer = "";
    pane.clients = new Set();
    pane.attention = { waiting: false, kind: null };
    this._bridge(pane);
    this.dormant.delete(id);
    this.panes.set(id, pane);
    // Only (re-)run the command on a fresh session; a reattach already has it.
    if (fresh || !this.tmux) this._runStartup(pane);
    this._persistState();
    return this.info(id);
  }

  /** Drop a dormant pane for good (user chose not to recover it). */
  discardDormant(id) {
    const pane = this.dormant.get(id);
    if (!pane) return;
    if (this.tmux) {
      // If its session was merely set aside (still alive), kill it now.
      spawnSync(this.tmuxBin, this._tx(["kill-session", "-t", "fleet_" + id], pane.sock), { stdio: "ignore" });
    }
    this.dormant.delete(id);
    this._persistState();
  }

  attach(id, ws) {
    const pane = this.panes.get(id);
    if (!pane) {
      try {
        ws.close();
      } catch {}
      return;
    }
    pane.clients.add(ws);
    // Strip at replay time (not as chunks arrive) so a query split across two
    // pty data events still matches once assembled.
    safeSend(ws, { t: "d", d: stripTermQueries(pane.buffer) });
    // Replaying pane.buffer alone can't rebuild a full-screen TUI's screen on a
    // fresh reconnect (the box would show blank). Give the client a beat to open
    // and send its size, then have tmux repaint the authoritative current screen.
    setTimeout(() => this._forceRedraw(pane), 60);
    ws.on("message", (raw) => {
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        return;
      }
      if (m.t === "d") {
        try {
          pane.pty.write(m.d);
        } catch {}
      } else if (m.t === "r") {
        try {
          pane.pty.resize(Math.max(2, m.cols | 0), Math.max(2, m.rows | 0));
        } catch {}
      }
    });
    ws.on("close", () => pane.clients.delete(ws));
  }

  /** `detail`: why a turn was cut off (Interrupt / StopFailure hooks), for the inbox and pushes. */
  setAttention(id, kind, detail = null) {
    const pane = this.panes.get(id);
    if (!pane) return;
    pane.attention = detail ? { waiting: true, kind, detail } : { waiting: true, kind };
    // Stop / Notification / PermissionRequest all mean the turn is over: the
    // agent is either done or blocked on you. Either way it stopped working.
    pane.work.hook = false;
    this._syncWork(pane);
    this.emit("attention", id, kind);
  }

  clearAttention(id) {
    const pane = this.panes.get(id);
    if (pane) pane.attention = { waiting: false, kind: null };
  }

  /**
   * The pane's screen as text (tmux capture-pane, wrapped lines joined) — what
   * the fleet inbox parses a pending prompt from (term-prompt.js). Null
   * without tmux or for a pane that isn't live.
   */
  screen(id) {
    const pane = this.panes.get(id);
    if (!pane || !this.tmux) return null;
    const r = spawnSync(this.tmuxBin, this._tx(["capture-pane", "-p", "-J", "-t", "fleet_" + id], pane.sock), {
      encoding: "utf8",
      timeout: 3000,
    });
    return r.status === 0 ? r.stdout : null;
  }

  /**
   * The last `lines` lines of the pane, scrollback included, as plain text —
   * the phone's Copy sheet (client term-clipboard.ts): tmux owns touch
   * selection, so this is the only way to copy something off the terminal.
   */
  screenText(id, lines = 400) {
    const pane = this.panes.get(id);
    if (!pane || !this.tmux) return null;
    const n = Math.max(20, Math.min(5000, Number(lines) || 400));
    const r = spawnSync(this.tmuxBin, this._tx(["capture-pane", "-p", "-J", "-S", `-${n}`, "-t", "fleet_" + id], pane.sock), {
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return r.status === 0 ? r.stdout.replace(/\s+$/, "") : null;
  }

  /**
   * Press keys in a pane from the inbox. `keys` are tmux key names ("Down",
   * "Enter"); `text`, if given, is typed literally first (-l, so nothing in it
   * is interpreted as a key name). Returns false without tmux.
   */
  sendKeys(id, { keys = [], text = "" } = {}) {
    const pane = this.panes.get(id);
    if (!pane || !this.tmux) return false;
    const t = (args) => spawnSync(this.tmuxBin, this._tx(["send-keys", "-t", "fleet_" + id, ...args], pane.sock), { stdio: "ignore", timeout: 3000 });
    if (text) t(["-l", text]);
    for (const k of keys) t([k]); // one at a time: the TUI redraws between moves
    return true;
  }

  /** Paste multi-line text as ONE input (bracketed paste — newlines don't submit), then Enter. */
  pasteText(id, text) {
    const pane = this.panes.get(id);
    if (!pane || !this.tmux) return false;
    const buf = "fleet_paste_" + id;
    const t = (args, input) =>
      spawnSync(this.tmuxBin, this._tx(args, pane.sock), { input, stdio: [input ? "pipe" : "ignore", "ignore", "ignore"], timeout: 3000 });
    t(["load-buffer", "-b", buf, "-"], text);
    t(["paste-buffer", "-p", "-d", "-b", buf, "-t", "fleet_" + id]);
    setTimeout(() => t(["send-keys", "-t", "fleet_" + id, "Enter"]), 300);
    return true;
  }

  /**
   * The hook-driven half of the working signal (UserPromptSubmit ⇒ true). Sticky:
   * it stays true through long silent tool calls, until a Stop/Notification hook
   * lands in `setAttention` (or the pane is closed). See WORK_IDLE_MS above.
   */
  setWorking(id, on) {
    const pane = this.panes.get(id);
    if (!pane) return;
    pane.work.hook = !!on;
    this._syncWork(pane);
  }

  isWorking(id) {
    const pane = this.panes.get(id);
    return !!pane && (pane.work.hook || pane.work.out);
  }

  // Recompute the OR of both signals and emit only on an edge, so a pane
  // streaming megabytes produces one event, not one per chunk.
  _syncWork(pane) {
    const on = pane.work.hook || pane.work.out;
    if (on === pane.work.active) return;
    pane.work.active = on;
    // When it last started OR stopped working — the phone list's "most
    // recently active first" (main.ts reflowMobileOrder). Edge-only, so free.
    pane.lastActiveAt = Date.now();
    this.emit("work", pane.id, on);
  }

  _sweepWork() {
    const cutoff = Date.now() - WORK_IDLE_MS;
    for (const pane of this.panes.values()) {
      if (pane.work.out && pane.work.last < cutoff) {
        pane.work.out = false;
        this._syncWork(pane);
      }
    }
  }

  setFollowUp(id, on) {
    const pane = this.panes.get(id) || this.dormant.get(id);
    if (!pane) return;
    pane.followUp = !!on;
    this._persistState();
  }

  // The last prompt the user submitted to this pane's Claude (from the
  // UserPromptSubmit hook). Pinned in the UI so you can see what you last asked.
  setLastInput(id, text) {
    const pane = this.panes.get(id) || this.dormant.get(id);
    if (!pane) return;
    pane.lastInput = String(text || "").slice(0, 2000);
    this._persistState();
  }

  lastInputOf(id) {
    return (this.panes.get(id) || this.dormant.get(id))?.lastInput || "";
  }

  // A user-chosen tint for this pane's border (a hex string, or "" to clear).
  setColor(id, color) {
    const pane = this.panes.get(id) || this.dormant.get(id);
    if (!pane) return;
    pane.color = String(color || "").slice(0, 32);
    this._persistState();
  }

  // A user-chosen display name ("" = fall back to the cwd basename in the UI).
  setName(id, name) {
    const pane = this.panes.get(id) || this.dormant.get(id);
    if (!pane) return;
    pane.name = String(name || "").trim().slice(0, 60);
    this._persistState();
  }

  /**
   * Push `name=value` into this pane's tmux session environment table (NOT
   * pty input — a control command tmux keeps out-of-band from the pane's
   * data stream). It never touches `pane.buffer`, so it's invisible to the
   * WS broadcast, the scrollback replay, and snapshots; it does reach any
   * NEW subprocess the pane's shell spawns afterward (tmux merges its
   * session environment into processes it starts), which is exactly what
   * lets a Bash-tool command reference `$name` without the agent ever
   * having seen the value as chat text. See secret-vault.js for the
   * lifecycle (TTL, single-window binding) built on top of this primitive.
   * Live panes only — no tmux, no pane, no dice.
   */
  setPaneEnv(id, name, value) {
    const pane = this.panes.get(id);
    if (!this.tmux || !pane) return false;
    const r = spawnSync(
      this.tmuxBin,
      this._tx(["set-environment", "-t", "fleet_" + id, name, value], pane.sock),
      { stdio: "ignore" }
    );
    return r.status === 0;
  }

  /** Undo setPaneEnv. Best-effort: a pane/session that's already gone is not an error here. */
  unsetPaneEnv(id, name) {
    const pane = this.panes.get(id) || this.dormant.get(id);
    if (!this.tmux || !pane) return false;
    const r = spawnSync(
      this.tmuxBin,
      this._tx(["set-environment", "-u", "-t", "fleet_" + id, name], pane.sock),
      { stdio: "ignore" }
    );
    return r.status === 0;
  }

  /** User closed the pane (×) — destroy it for good. */
  kill(id) {
    const pane = this.panes.get(id);
    if (!pane) {
      // Closing a pane that's already dormant just discards it.
      if (this.dormant.has(id)) this.discardDormant(id);
      return;
    }
    pane._intentional = true; // stop onExit from resurrecting it as dormant
    if (this.tmux) {
      spawnSync(this.tmuxBin, this._tx(["kill-session", "-t", "fleet_" + id], pane.sock), { stdio: "ignore" });
    }
    try {
      pane.pty.kill();
    } catch {}
    this.panes.delete(id);
    this._persistState();
  }

  /**
   * Set a pane aside without killing its work (used by layout "Replace"). The
   * tmux session keeps running detached; the pane goes dormant and can be
   * respawned later with its Claude session fully intact. Without tmux there's
   * nothing to detach, so it behaves like a recoverable (but fresh-on-respawn)
   * dormant pane.
   */
  setAside(id) {
    const pane = this.panes.get(id);
    if (!pane) return null;
    pane._intentional = true; // detaching kills the bridge pty; don't double-handle
    const alive = this._hasSession(id, pane.sock);
    try {
      pane.pty.kill(); // kills the attach client → detaches; tmux session lives on
    } catch {}
    this.panes.delete(id);
    pane.pty = null;
    pane.clients = new Set();
    pane.buffer = "";
    pane.work = { hook: false, out: false, last: 0, active: false };
    pane.sessionAlive = alive;
    this.dormant.set(id, pane);
    this._persistState();
    return this._dormantInfo(pane);
  }

  /**
   * Record the Claude Code session id running inside this shell, as reported by
   * a hook. Cheap and idempotent — hooks fire constantly, so this only writes
   * state when the id actually changes.
   */
  setSdkSessionId(id, sid) {
    const p = this.panes.get(id);
    if (!p || !sid || p.sdkSessionId === sid) return;
    p.sdkSessionId = sid;
    this._persistState();
  }

  sdkSessionIdOf(id) {
    return this.panes.get(id)?.sdkSessionId || null;
  }

  agentModeOf(id) {
    return this.panes.get(id)?.agentMode || "";
  }

  info(id) {
    const p = this.panes.get(id);
    if (!p) return null;
    return {
      id: p.id,
      kind: "pty",
      cwd: p.cwd,
      cmd: p.cmd,
      session: p.session,
      // Exposed so registry.list() can sort ACROSS both managers — without it
      // that sort silently compares undefined and does nothing.
      order: p.order,
      attention: p.attention,
      working: p.work.hook || p.work.out,
      lastActiveAt: p.lastActiveAt || null,
      followUp: p.followUp,
      lastInput: p.lastInput || "",
      color: p.color || "",
      name: p.name || "",
      createdAt: p.createdAt,
    };
  }

  _dormantInfo(p) {
    return {
      id: p.id,
      kind: "pty",
      cwd: p.cwd,
      cmd: p.cmd,
      session: p.session,
      followUp: p.followUp,
      name: p.name || "",
      createdAt: p.createdAt,
      order: p.order,
      sessionAlive: !!p.sessionAlive,
    };
  }

  sessionOf(id) {
    return (this.panes.get(id) || this.dormant.get(id))?.session ?? null;
  }

  // `session` ignored — one workspace per machine (see pane-registry.js). Used
  // by layout "Replace", which must set aside EVERY pane on screen; filtering
  // by the requesting window's session would leave panes another window (or an
  // older session id) created sitting there after the replace.
  idsOf() {
    return [...this.panes.values()].map((p) => p.id);
  }

  // `session` ignored — see idsOf above. Every window shows every pane now, so
  // a drag-reorder has to apply to whatever ids the client sent, regardless of
  // which window originally created them.
  reorder(_session, ids) {
    let i = 0;
    for (const id of ids) {
      const p = this.panes.get(id);
      if (p) p.order = i++;
    }
    this._persistState();
  }

  /**
   * Assign order from an id -> position map computed ACROSS both managers.
   * `reorder` above can't do that job: it numbers only the ids it owns, 0..n,
   * so a grid holding both kinds ends up with two independent sequences and
   * every position collides with its opposite number. That was survivable when
   * kinds rarely mixed; flipping a pane's view mixes them constantly.
   */
  applyOrder(orderById) {
    for (const [id, n] of orderById) {
      const p = this.panes.get(id);
      if (p) p.order = n;
    }
    this._persistState();
  }

  list(session) {
    return [...this.panes.values()]
      .filter((p) => session === undefined || p.session === session)
      .sort((a, b) => a.order - b.order)
      .map((p) => this.info(p.id));
  }

  dormantList(session) {
    return [...this.dormant.values()]
      .filter((p) => session === undefined || p.session === session)
      .sort((a, b) => a.order - b.order)
      .map((p) => this._dormantInfo(p));
  }
}

function safeSend(ws, obj) {
  try {
    ws.send(JSON.stringify(obj));
  } catch {}
}
