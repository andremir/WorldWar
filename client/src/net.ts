import type { ClientMsg, ServerMsg } from '../../shared/types.ts';

// In production the client is served from the same origin as the server (one
// Railway service), so connect same-origin over wss. In local dev the server is
// on :3001. VITE_WS_URL overrides both.
const WS_URL =
  import.meta.env.VITE_WS_URL ??
  (location.protocol === 'https:' ? `wss://${location.host}` : `ws://${location.hostname}:3001`);

type Handler = (msg: ServerMsg) => void;

export class Net {
  private ws: WebSocket | null = null;
  private queue: ClientMsg[] = [];
  private reconnectDelay = 500;
  /** Mutations sent but not yet acked — re-sent with the SAME id after a
   * reconnect (the server's dedup makes that exactly-once). */
  private unacked = new Map<string, ClientMsg>();

  constructor(
    private onMessage: Handler,
    private onOpen: () => void,
  ) {}

  connect() {
    this.ws = new WebSocket(WS_URL);
    this.ws.onopen = () => {
      this.reconnectDelay = 500;
      this.onOpen();
      // Queued messages already carry their action id — raw send, or they'd
      // be stamped a SECOND id and apply twice after reconnect.
      for (const msg of this.queue.splice(0)) this.sendRaw(msg);
    };
    this.ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as ServerMsg;
        if (msg.type === 'ack' && !(msg.ok === false && msg.error === 'IN_FLIGHT')) {
          this.unacked.delete(msg.aid);
        }
        // Retry unresolved mutations only once the session is authenticated
        // again — same ids, so the server dedups anything that already ran.
        if (msg.type === 'welcome' && this.unacked.size && this.ws?.readyState === WebSocket.OPEN) {
          for (const m of this.unacked.values()) this.ws.send(JSON.stringify(m));
        }
        this.onMessage(msg);
      } catch {
        /* ignore malformed frames */
      }
    };
    this.ws.onclose = () => {
      setTimeout(() => this.connect(), this.reconnectDelay);
      this.reconnectDelay = Math.min(8000, this.reconnectDelay * 2);
    };
  }

  private aidSeq = 0;
  // Random per-page-load scope: without it, every reload restarts the counter
  // at w1 and the server's dedup table silently swallows the "retried" ids.
  private aidScope = Math.random().toString(36).slice(2, 10);

  send(msg: ClientMsg) {
    // Every mutation carries an action id: the server dedups retries, and the
    // ack (ok or error) correlates exactly — same contract the agents use.
    const MUTATIONS_EXEMPT = new Set(['auth', 'view', 'leaderboard', 'adminStats']);
    const out = MUTATIONS_EXEMPT.has(msg.type) || msg.aid ? msg : { ...msg, aid: `w${this.aidScope}-${++this.aidSeq}` };
    this.sendRaw(out);
  }

  /** Send without (re)stamping an id — for already-stamped/queued messages. */
  private sendRaw(out: ClientMsg) {
    if (out.aid) this.unacked.set(out.aid, out);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(out));
    } else {
      this.queue.push(out);
    }
  }
}
