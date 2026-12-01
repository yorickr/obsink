export interface HttpResponse {
  status: number;
  bytes: Uint8Array;
  json(): any;
}

export interface Http {
  request(method: string, url: string, opts?: { headers?: Record<string, string>; body?: Uint8Array | string }): Promise<HttpResponse>;
}

export const fetchHttp: Http = {
  async request(method, url, opts) {
    const headers = { ...(opts?.headers ?? {}) };
    let body: BodyInit | undefined;
    if (typeof opts?.body === "string") {
      headers["content-type"] = "application/json";
      body = opts.body;
    } else if (opts?.body) {
      body = new Uint8Array(opts.body).buffer as ArrayBuffer;
    }
    const r = await fetch(url, { method, headers, body });
    const bytes = new Uint8Array(await r.arrayBuffer());
    return {
      status: r.status,
      bytes,
      json: () => JSON.parse(new TextDecoder().decode(bytes)),
    };
  },
};

export class Api {
  constructor(private http: Http, private base: string, private token: string | null) {}

  private url(p: string): string {
    return this.base.replace(/\/+$/, "") + p;
  }

  private auth(): Record<string, string> {
    return this.token ? { authorization: `Bearer ${this.token}` } : {};
  }

  async pair(code: string, name: string): Promise<{ device_id: string; token: string }> {
    const r = await this.http.request("POST", this.url("/pair"), { body: JSON.stringify({ code, name }) });
    if (r.status !== 200) throw new Error(`pairing failed (${r.status})`);
    return r.json();
  }

  async getVault(): Promise<{ initialized: boolean; salt: string | null; kdf: { opslimit: number; memlimit: number } | null; key_check: string | null }> {
    const r = await this.http.request("GET", this.url("/vault"), { headers: this.auth() });
    if (r.status !== 200) throw new Error(`vault request failed (${r.status})`);
    return r.json();
  }

  async putVault(v: { salt: string; kdf: { opslimit: number; memlimit: number }; key_check: string }): Promise<boolean> {
    const r = await this.http.request("PUT", this.url("/vault"), { headers: this.auth(), body: JSON.stringify(v) });
    if (r.status === 409) return false;
    if (r.status !== 204) throw new Error(`vault init failed (${r.status})`);
    return true;
  }

  async putBlob(hash: string, data: Uint8Array): Promise<void> {
    const head = await this.http.request("HEAD", this.url(`/blob/${hash}`), { headers: this.auth() });
    if (head.status === 200) return;
    const r = await this.http.request("PUT", this.url(`/blob/${hash}`), { headers: this.auth(), body: data });
    if (r.status !== 204) throw new Error(`blob upload failed (${r.status})`);
  }

  async getBlob(hash: string): Promise<Uint8Array> {
    const r = await this.http.request("GET", this.url(`/blob/${hash}`), { headers: this.auth() });
    if (r.status !== 200) throw new Error(`blob download failed (${r.status})`);
    return r.bytes;
  }
}
