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

  send(msg: ClientMsg) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    } else {
      this.queue.push(msg);
    }
  }
}
