import type { Auth } from "./auth";

export interface HttpResponse {
  status: number;
  bytes: Uint8Array;
  json(): any;
}

export interface Http {
  request(method: string, url: string, opts?: { headers?: Record<string, string>; body?: Uint8Array | string; maxBytes?: number }): Promise<HttpResponse>;
}

export const fetchHttp: Http = {
  async request(method, url, opts) {
    const headers = { ...(opts?.headers ?? {}) };
    let body: BodyInit | undefined;
    if (typeof opts?.body === "string") {
      headers["content-type"] ??= "application/json";
      body = opts.body;
    } else if (opts?.body) {
      body = new Uint8Array(opts.body).buffer as ArrayBuffer;
    }
    const r = await fetch(url, { method, headers, body });
    const max = opts?.maxBytes;
    let bytes: Uint8Array;
    if (max === undefined || !r.body) {
      bytes = new Uint8Array(await r.arrayBuffer());
    } else {
      if (Number(r.headers.get("content-length") ?? 0) > max) {
        await r.body.cancel();
        throw new Error(`response is larger than ${max} bytes`);
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > max) {
          await reader.cancel();
          throw new Error(`response is larger than ${max} bytes`);
        }
        chunks.push(value);
      }
      bytes = new Uint8Array(size);
      let at = 0;
      for (const c of chunks) {
        bytes.set(c, at);
        at += c.length;
      }
    }
    return {
      status: r.status,
      bytes,
      json: () => JSON.parse(new TextDecoder().decode(bytes)),
    };
  },
};

export const MAX_BLOB_BYTES = 256 * 1024 * 1024;
const SEAL_OVERHEAD = 1 + 24 + 16;

export class Api {
  constructor(private http: Http, private base: string, private auth: Auth | null) {}

  private url(p: string): string {
    return this.base.replace(/\/+$/, "") + p;
  }

  /** Sends with the current session. On 401 it logs in again and retries one time. */
  private async call(method: string, p: string, body?: Uint8Array | string, maxBytes?: number): Promise<HttpResponse> {
    for (let fresh = false; ; fresh = true) {
      const headers: Record<string, string> = this.auth ? { authorization: `Bearer ${await this.auth.session(fresh)}` } : {};
      const r = await this.http.request(method, this.url(p), { headers, body, maxBytes });
      if (r.status !== 401 || !this.auth || fresh) return r;
    }
  }

  async getVault(): Promise<{ initialized: boolean; salt: string | null; kdf: { opslimit: number; memlimit: number } | null; key_check: string | null }> {
    const r = await this.call("GET", "/vault");
    if (r.status !== 200) throw new Error(`vault request failed (${r.status})`);
    return r.json();
  }

  async putVault(v: { salt: string; kdf: { opslimit: number; memlimit: number }; key_check: string }): Promise<boolean> {
    const r = await this.call("PUT", "/vault", JSON.stringify(v));
    if (r.status === 409) return false;
    if (r.status !== 204) throw new Error(`vault init failed (${r.status})`);
    return true;
  }

  async putBlob(hash: string, data: Uint8Array): Promise<void> {
    const head = await this.call("HEAD", `/blob/${hash}`);
    if (head.status === 200) return;
    const r = await this.call("PUT", `/blob/${hash}`, data);
    if (r.status !== 204) throw new Error(`blob upload failed (${r.status})`);
  }

  async getBlob(hash: string, maxBytes = MAX_BLOB_BYTES): Promise<Uint8Array> {
    const r = await this.call("GET", `/blob/${hash}`, undefined, maxBytes + SEAL_OVERHEAD);
    if (r.status !== 200) throw new Error(`blob download failed (${r.status})`);
    return r.bytes;
  }
}
