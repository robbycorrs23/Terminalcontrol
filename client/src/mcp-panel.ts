/**
 * Connectors (MCP servers) for one chat pane: what's connected, what failed and
 * why, with Reconnect and an on/off switch per server.
 *
 * The list arrives as the pane's `mcp` event (claude-driver.js): status only
 * from each init, then full detail (errors, tool counts) from
 * Query.mcpServerStatus() whenever this sheet asks (`mcpRefresh`). Actions go
 * over the pane's own socket (`mcpReconnect` / `mcpToggle`), and the driver
 * re-sends the list after each one, so the sheet just re-renders on `mcp`.
 *
 * "needs-auth" can't be fixed from here: a claude.ai connector is signed in
 * on claude.ai, any other server with /mcp in a terminal — the card says which.
 * Reuses the inbox's drawer/card styles; all text via textContent.
 */
import { el } from "./chat-steps";

export type McpServer = {
  name: string;
  status: "connected" | "failed" | "needs-auth" | "pending" | "disabled";
  source: string;
  error?: string;
  tools?: number;
  transport?: string;
};

type Host = {
  title: string;
  send: (msg: object) => void;
};

let panel: HTMLElement | null = null;
let body: HTMLElement;
let titleEl: HTMLElement;
let host: Host | null = null;
let busy = new Set<string>(); // servers with an action in flight

const STATUS_TEXT: Record<McpServer["status"], string> = {
  connected: "Connected",
  failed: "Failed",
  "needs-auth": "Needs sign-in",
  pending: "Connecting…",
  disabled: "Off",
};

/** Servers that want a look: FAILED only. "needs-auth" is usually a claude.ai
 *  connector you never signed into — counting those would light the warning
 *  forever on an account with a long connector catalogue. */
export function mcpTrouble(list: McpServer[] | null): number {
  return (list || []).filter((s) => s.status === "failed").length;
}

export function openMcpPanel(h: Host, list: McpServer[] | null) {
  if (!panel) build();
  host = h;
  busy = new Set();
  titleEl.textContent = `Connectors · ${h.title}`;
  panel!.hidden = false;
  render(list, true);
  h.send({ t: "mcpRefresh" });
}

/** A new `mcp` event for the pane whose sheet is open. */
export function updateMcpPanel(list: McpServer[], actionError?: string) {
  if (!panel || panel.hidden) return;
  busy = new Set();
  render(list, false, actionError);
}

export function mcpPanelOpen() {
  return !!panel && !panel.hidden;
}

function close() {
  if (panel) panel.hidden = true;
  host = null;
}

function build() {
  panel = el("div", "inbox mcp-panel");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Connectors");
  panel.hidden = true;
  const head = el("div", "inbox-head");
  titleEl = el("span", "inbox-title");
  const done = el("button", "inbox-done") as HTMLButtonElement;
  done.textContent = "Done";
  done.addEventListener("click", close);
  head.append(titleEl, done);
  body = el("div", "inbox-list");
  panel.append(head, body);
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  });
  document.body.append(panel);
}

function render(list: McpServer[] | null, loading: boolean, actionError?: string) {
  body.textContent = "";
  if (actionError) {
    const e = el("div", "inbox-empty mcp-action-error");
    e.textContent = actionError;
    body.append(e);
  }
  if (!list) {
    const n = el("div", "inbox-empty");
    n.textContent = loading ? "Loading…" : "This session hasn't reported its connectors yet — send a message first.";
    body.append(n);
    return;
  }
  if (!list.length) {
    const n = el("div", "inbox-empty");
    n.textContent = "No connectors (MCP servers) in this session.";
    body.append(n);
    return;
  }
  // Grouped by what you'd do about it: broken first, unused sign-ins near the end.
  const groups: [string, McpServer["status"][], string][] = [
    ["Failed", ["failed"], ""],
    ["Connected", ["connected", "pending"], ""],
    [
      "Not signed in",
      ["needs-auth"],
      "claude.ai connectors sign in on claude.ai → Settings → Connectors; other servers with /mcp in a terminal pane. Then tap Reconnect.",
    ],
    ["Off", ["disabled"], ""],
  ];
  for (const [title, statuses, note] of groups) {
    const rows = list.filter((s) => statuses.includes(s.status)).sort((a, b) => a.name.localeCompare(b.name));
    if (!rows.length) continue;
    const sec = el("div", "inbox-sec");
    const h = el("div", "inbox-sec-h");
    h.textContent = `${title} · ${rows.length}`;
    sec.append(h);
    if (note) {
      const n = el("div", "sched-intro");
      n.textContent = note;
      sec.append(n);
    }
    for (const s of rows) sec.append(card(s));
    body.append(sec);
  }
}

function card(s: McpServer): HTMLElement {
  const c = el("div", `inbox-card mcp-card ${s.status}`);
  const head = el("div", "ic-head");
  const who = el("span", "ic-who");
  const name = el("span", "ic-name");
  name.textContent = s.name;
  const where = el("span", "ic-where");
  where.textContent = [s.source && s.source !== "dynamic" ? s.source : "", s.transport || "", s.tools != null ? `${s.tools} tool${s.tools === 1 ? "" : "s"}` : ""]
    .filter(Boolean)
    .join(" · ");
  who.append(name, where);
  const pill = el("span", `mcp-status ${s.status}`);
  pill.textContent = busy.has(s.name) ? "Working…" : STATUS_TEXT[s.status] || s.status;
  head.append(who, pill);
  c.append(head);
  if (s.status === "failed" && s.error) {
    const e = el("div", "ic-snippet mcp-error");
    e.textContent = s.error;
    c.append(e);
  }

  const acts = el("div", "ic-actions");
  const act = (label: string, msg: object, primary = false) => {
    const b = el("button", primary ? "ib primary" : "ib") as HTMLButtonElement;
    b.textContent = label;
    b.disabled = busy.has(s.name);
    b.addEventListener("click", () => {
      busy.add(s.name);
      pill.textContent = "Working…";
      acts.querySelectorAll("button").forEach((x) => ((x as HTMLButtonElement).disabled = true));
      host?.send(msg);
    });
    acts.append(b);
  };
  if (s.status === "disabled") act("Turn on", { t: "mcpToggle", name: s.name, enabled: true }, true);
  else {
    act("Reconnect", { t: "mcpReconnect", name: s.name }, s.status === "failed" || s.status === "needs-auth");
    act("Turn off", { t: "mcpToggle", name: s.name, enabled: false });
  }
  c.append(acts);
  return c;
}
