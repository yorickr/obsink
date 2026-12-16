import { LoginRequired, type Auth } from "./auth";
import type { ServerMessage, ServerReply } from "./messages";
import { DEAD_AFTER_MS, PING_EVERY_MS, RETRY_BASE_MS, RETRY_CAP_MS } from "./protocol-constants";

const REAUTH_RETRY_MS = 5_000;
const REAUTH_MIN_DELAY_MS = 500;

export function retryDelayMs(attempt: number): number {
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt);
}

export type ConnState = "connecting" | "open" | "closed";

export interface TransportOptions {
  url: string;
  auth: Auth;
  /** The device must log in again. The transport stops retrying until reconnectNow. */
  onLoginRequired?: (e: Error) => void;
  WebSocketCtor?: typeof WebSocket;
  onMessage: (m: ServerMessage) => void;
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
  private waiters = new Map<string, { resolve: (m: ServerReply) => void; reject: (e: Error) => void }>();
  private lastSeen = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private failsBeforeReady = 0;
  private reauthTimer: ReturnType<typeof setTimeout> | null = null;
  private needFresh = false;
  private gen = 0;
  private authenticating = false;

  constructor(private o: TransportOptions) {}

  get connected(): boolean {
    return this.ready;
  }

  /** A connection attempt runs. The wait before the next attempt does not count. */
  get connecting(): boolean {
    return !this.stopped && !this.ready && (this.authenticating || this.ws !== null);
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

    for (const waiter of this.waiters.values()) waiter.reject(new Error("disconnected"));

    this.waiters.clear();

    if (wasReady || ws) this.o.onClose(this.failsBeforeReady >= 3);
  }

  private retryLater(): void {
    if (this.stopped) return;

    this.retry = setTimeout(() => void this.open(), retryDelayMs(this.attempt++));
  }

  private authFailed(error: unknown): boolean {
    if (!(error instanceof LoginRequired)) return false;

    this.o.onLoginRequired?.(error);

    return true;
  }

  private async open(): Promise<void> {
    const gen = ++this.gen;
    let session: string;

    this.authenticating = true;

    try {
      session = await this.o.auth.session(this.needFresh);

      if (gen === this.gen) this.authenticating = false;
    } catch (error) {
      if (gen === this.gen) this.authenticating = false;

      if (gen !== this.gen || this.stopped) return;

      if (!this.authFailed(error)) this.retryLater();

      return;
    }

    if (gen !== this.gen || this.stopped) return;

    const Ctor = this.o.WebSocketCtor ?? WebSocket;
    const ws = new Ctor(this.o.url);

    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ "t": "auth", session }));

    ws.onmessage = (messageEvent) => {
      this.lastSeen = Date.now();
      const serverMessage: ServerMessage = JSON.parse(
        typeof messageEvent.data === "string"
          ? messageEvent.data
          : new TextDecoder().decode(messageEvent.data as ArrayBuffer),
      );

      if (serverMessage.t === "pong") return;

      if (serverMessage.t === "reauthed") return this.scheduleReauth();

      if (serverMessage.t === "ready" && !this.ready) {
        this.ready = true;
        this.attempt = 0;
        this.failsBeforeReady = 0;
        this.needFresh = false;
        this.startPing();
        this.scheduleReauth();
        this.o.onMessage(serverMessage);
        this.o.onOpen();

        return;
      }

      if ("id" in serverMessage && serverMessage.id !== "" && this.waiters.has(serverMessage.id)) {
        const waiter = this.waiters.get(serverMessage.id)!;

        this.waiters.delete(serverMessage.id);
        waiter.resolve(serverMessage);

        return;
      }

      this.o.onMessage(serverMessage);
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

        if (gen === this.gen) this.send({ "t": "reauth", session });
      } catch (error) {
        if (gen === this.gen && !this.authFailed(error))
          this.reauthTimer = setTimeout(() => void run(), REAUTH_RETRY_MS);
      }
    };

    this.reauthTimer = setTimeout(() => void run(), Math.max(REAUTH_MIN_DELAY_MS, this.o.auth.refreshAt - Date.now()));
  }

  private startPing(): void {
    this.lastSeen = Date.now();
    const every = this.o.pingMs ?? PING_EVERY_MS;
    const dead = this.o.deadMs ?? DEAD_AFTER_MS;

    this.timer = setInterval(() => {
      if (Date.now() - this.lastSeen > dead) {
        this.ws?.close();
        this.ws?.onclose?.(new Event("close") as any);

        return;
      }

      this.send({ "t": "ping" });
    }, every);
  }

  send(match: unknown): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false;

    this.ws.send(JSON.stringify(match));

    return true;
  }

  request(requestMessage: Record<string, unknown>): Promise<ServerReply> {
    const id = String(++this.reqId);

    return new Promise((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });

      if (!this.send({ ...requestMessage, id })) {
        this.waiters.delete(id);
        reject(new Error("offline"));
      }
    });
  }
}
