import { LoginRequired, type Auth } from "./auth";

export type ConnState = "connecting" | "open" | "closed";

export interface TransportOptions {
  url: string;
  auth: Auth;
  /** The device must log in again. The transport stops retrying until reconnectNow. */
  onLoginRequired?: (e: Error) => void;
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
  private reauthTimer: ReturnType<typeof setTimeout> | null = null;
  private needFresh = false;
  private gen = 0;

  constructor(private o: TransportOptions) {}

  get connected(): boolean {
    return this.ready;
  }

  start(): void {
    this.stopped = false;
    void this.open();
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
    void this.open();
  }

  private teardown(): void {
    this.gen++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.reauthTimer) clearTimeout(this.reauthTimer);
    this.reauthTimer = null;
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

  private retryLater(): void {
    if (this.stopped) return;
    const delay = Math.min(30000, 500 * 2 ** this.attempt++);
    this.retry = setTimeout(() => void this.open(), delay);
  }

  private authFailed(e: unknown): boolean {
    if (!(e instanceof LoginRequired)) return false;
    this.o.onLoginRequired?.(e);
    return true;
  }

  private async open(): Promise<void> {
    const gen = ++this.gen;
    let session: string;
    try {
      session = await this.o.auth.session(this.needFresh);
    } catch (e) {
      if (gen !== this.gen || this.stopped) return;
      if (!this.authFailed(e)) this.retryLater();
      return;
    }
    if (gen !== this.gen || this.stopped) return;
    const Ctor = this.o.WebSocketCtor ?? WebSocket;
    const ws = new Ctor(this.o.url);
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ t: "auth", session }));
    ws.onmessage = (ev) => {
      this.lastSeen = Date.now();
      const m = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
      if (m.t === "pong") return;
      if (m.t === "reauthed") return this.scheduleReauth();
      if (m.t === "ready" && !this.ready) {
        this.ready = true;
        this.attempt = 0;
        this.failsBeforeReady = 0;
        this.needFresh = false;
        this.startPing();
        this.scheduleReauth();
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
      if (!this.ready) {
        this.failsBeforeReady++;
        this.needFresh = true;
      }
      this.teardown();
      this.retryLater();
    };
    ws.onclose = lost;
    ws.onerror = lost;
  }

  /** Logs in again about 60 s before the session ends and sends `reauth` on the open socket. */
  private scheduleReauth(): void {
    if (this.reauthTimer) clearTimeout(this.reauthTimer);
    const gen = this.gen;
    const run = async () => {
      try {
        const session = await this.o.auth.session(true);
        if (gen === this.gen) this.send({ t: "reauth", session });
      } catch (e) {
        if (gen === this.gen && !this.authFailed(e)) this.reauthTimer = setTimeout(() => void run(), 5000);
      }
    };
    this.reauthTimer = setTimeout(() => void run(), Math.max(500, this.o.auth.refreshAt - Date.now()));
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
