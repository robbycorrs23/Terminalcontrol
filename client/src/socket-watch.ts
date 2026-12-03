/**
 * Notice a WebSocket that has died without saying so.
 *
 * On a phone in motion (Wi-Fi → cellular, a tunnel, a weak cell) a socket can
 * die without either end being told: readyState stays OPEN, sends vanish,
 * nothing arrives — the pane looks live and a message "sent" from it is never
 * answered on screen. Nothing else catches that while the app stays in front
 * (main.ts's resume rebuild only runs on a return). So the server sends
 * `{t:"hb"}` on every socket every HEARTBEAT (index.js), and here:
 *
 * - an OPEN socket that's heard nothing for DEAD_MS is rebuilt;
 * - a socket stuck CONNECTING for CONNECT_TIMEOUT_MS is rebuilt (a connect to
 *   a host that's gone silent otherwise hangs for a minute+);
 * - isFresh() lets a sender treat a quiet socket as down BEFORE writing into
 *   it — hold the message and reconnect, instead of losing it.
 *
 * The silence rules only arm once a socket has seen a heartbeat, so a new
 * bundle served by a server that doesn't send them yet (`npm run build`
 * without a restart) behaves exactly as before instead of churning.
 *
 * DEAD_MS is generous on purpose: the API only reports WHOLE messages, so a
 * big replay crawling over a weak link looks like silence until it lands, and
 * killing it mid-transfer would loop forever.
 */
const DEAD_MS = 45_000;
const CONNECT_TIMEOUT_MS = 12_000;
/** Heartbeats are every 10s; past this the socket is suspect for SENDING. */
const FRESH_MS = 20_000;

interface Watched {
  ws: WebSocket;
  onDead: () => void;
  since: number;
}

const lastRx = new WeakMap<WebSocket, number>();
/** Sockets whose server sends heartbeats (seen at least one). */
const beats = new WeakSet<WebSocket>();
const watched = new Set<Watched>();
let timer: number | undefined;

function sweep() {
  // A hidden page may be frozen (iOS) and is rebuilt wholesale on return
  // (main.ts recoverConnections) — judging it on stale clocks would just race that.
  if (document.visibilityState !== "visible") return;
  const now = Date.now();
  for (const w of [...watched]) {
    const s = w.ws.readyState;
    if (s === WebSocket.CLOSING || s === WebSocket.CLOSED) {
      watched.delete(w);
      continue;
    }
    const dead =
      s === WebSocket.CONNECTING
        ? now - w.since > CONNECT_TIMEOUT_MS
        : beats.has(w.ws) && now - (lastRx.get(w.ws) ?? w.since) > DEAD_MS;
    if (dead) {
      watched.delete(w);
      w.onDead();
    }
  }
  if (!watched.size && timer != null) {
    clearInterval(timer);
    timer = undefined;
  }
}

/** Watch a freshly created socket; `onDead` should replace it (each owner's reconnectNow). */
export function watchSocket(ws: WebSocket, onDead: () => void): void {
  const since = Date.now();
  ws.addEventListener("open", () => lastRx.set(ws, Date.now()));
  ws.addEventListener("message", (e) => {
    lastRx.set(ws, Date.now());
    if (typeof e.data === "string" && e.data.startsWith('{"t":"hb"')) beats.add(ws);
  });
  watched.add({ ws, onDead, since });
  if (timer == null) timer = window.setInterval(sweep, 3000);
}

/** OPEN and heard from recently — safe to send on. */
export function isFresh(ws: WebSocket | undefined | null): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  if (!beats.has(ws)) return true; // no heartbeats from this server: can't judge, trust OPEN
  const t = lastRx.get(ws);
  return t != null && Date.now() - t < FRESH_MS;
}
