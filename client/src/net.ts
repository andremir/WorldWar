import type { ClientMsg, ServerMsg } from '../../shared/types.ts';

const WS_URL = import.meta.env.VITE_WS_URL ?? `ws://${location.hostname}:3001`;

type Handler = (msg: ServerMsg) => void;

export class Net {
  private ws: WebSocket | null = null;
  private queue: ClientMsg[] = [];
  private reconnectDelay = 500;

  constructor(
    private onMessage: Handler,
    private onOpen: () => void,
  ) {}

  connect() {
    this.ws = new WebSocket(WS_URL);
    this.ws.onopen = () => {
      this.reconnectDelay = 500;
      this.onOpen();
      for (const msg of this.queue.splice(0)) this.send(msg);
    };
    this.ws.onmessage = (ev) => {
      try {
        this.onMessage(JSON.parse(ev.data) as ServerMsg);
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
    const out = MUTATIONS_EXEMPT.has(msg.type) ? msg : { ...msg, aid: `w${this.aidScope}-${++this.aidSeq}` };
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(out));
    } else {
      this.queue.push(out);
    }
  }
}
