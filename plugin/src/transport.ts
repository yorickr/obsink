export type ConnState = "connecting" | "open" | "closed";

export interface TransportOptions {
  url: string;
  token: string;
  WebSocketCtor?: typeof WebSocket;
  onMessage: (m: any) => void;
  onOpen: () => void;
  onClose: (authFailed: boolean) => void;
  pingMs?: number;
  deadMs?: number;
}

export class Transport {
  private ws: WebSocket | null = null;
  private ready = false;
  private stopped = true;
  private attempt = 0;
  private reqId = 0;
  private waiters = new Map<string, { resolve: (m: any) => void; reject: (e: Error) => void }>();
  private lastSeen = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private failsBeforeReady = 0;

  constructor(private o: TransportOptions) {}

  get connected(): boolean {
    return this.ready;
  }

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.teardown();
  }

  reconnectNow(): void {
    if (this.stopped) return;
    if (this.retry) clearTimeout(this.retry);
    this.teardown();
    this.attempt = 0;
    this.open();
  }

  private teardown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const ws = this.ws;
    this.ws = null;
    const wasReady = this.ready;
    this.ready = false;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {}
    }
    for (const w of this.waiters.values()) w.reject(new Error("disconnected"));
    this.waiters.clear();
    if (wasReady || ws) this.o.onClose(this.failsBeforeReady >= 3);
  }

  private open(): void {
    const Ctor = this.o.WebSocketCtor ?? WebSocket;
    const ws = new Ctor(this.o.url);
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ t: "auth", token: this.o.token }));
    ws.onmessage = (ev) => {
      this.lastSeen = Date.now();
      const m = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
      if (m.t === "pong") return;
      if (m.t === "ready" && !this.ready) {
        this.ready = true;
        this.attempt = 0;
        this.failsBeforeReady = 0;
        this.startPing();
        this.o.onMessage(m);
        this.o.onOpen();
        return;
      }
      if (m.id !== undefined && m.id !== "" && this.waiters.has(m.id)) {
        const w = this.waiters.get(m.id)!;
        this.waiters.delete(m.id);
        w.resolve(m);
        return;
      }
      this.o.onMessage(m);
    };
    const lost = () => {
      if (this.ws !== ws) return;
      if (!this.ready) this.failsBeforeReady++;
      this.teardown();
      if (!this.stopped) {
        const delay = Math.min(30000, 500 * 2 ** this.attempt++);
        this.retry = setTimeout(() => this.open(), delay);
      }
    };
    ws.onclose = lost;
    ws.onerror = lost;
  }

  private startPing(): void {
    this.lastSeen = Date.now();
    const every = this.o.pingMs ?? 20000;
    const dead = this.o.deadMs ?? 50000;
    this.timer = setInterval(() => {
      if (Date.now() - this.lastSeen > dead) {
        this.ws?.close();
        this.ws?.onclose?.(new Event("close") as any);
        return;
      }
      this.send({ t: "ping" });
    }, every);
  }

  send(m: unknown): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(m));
    return true;
  }

  request(m: Record<string, unknown>): Promise<any> {
    const id = String(++this.reqId);
    return new Promise((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });
      if (!this.send({ ...m, id })) {
        this.waiters.delete(id);
        reject(new Error("offline"));
      }
    });
  }
}
