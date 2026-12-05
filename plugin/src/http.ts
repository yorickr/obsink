import type { Auth } from "./auth";

export interface HttpResponse {
  status: number;
  bytes: Uint8Array;
  json(): any;
}

export interface Http {
  request(method: string, url: string, opts?: { headers?: Record<string, string>; body?: Uint8Array | string; maxBytes?: number }): Promise<HttpResponse>;
}

function tooLarge(max: number): Error {
  return new Error(`response is larger than ${max} bytes`);
}

async function readLimited(res: Response, max: number): Promise<Uint8Array> {
  const body = res.body!;

  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await body.cancel();

    throw tooLarge(max);
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();

  for (;;) {
    const { done, value } = await reader.read();

    if (done) break;

    size += value.length;

    if (size > max) {
      await reader.cancel();

      throw tooLarge(max);
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(size);
  let at = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }

  return bytes;
}

function requestBody(headers: Record<string, string>, body: Uint8Array | string | undefined): BodyInit | undefined {
  if (typeof body === "string") {
    headers["content-type"] ??= "application/json";

    return body;
  }

  return body ? (new Uint8Array(body).buffer as ArrayBuffer) : undefined;
}

export const fetchHttp: Http = {
  async request(method, url, opts) {
    const headers = { ...(opts?.headers ?? {}) };
    const body = requestBody(headers, opts?.body);
    const res = await fetch(url, { method, headers, body });
    const max = opts?.maxBytes;
    const bytes = max === undefined || !res.body ? new Uint8Array(await res.arrayBuffer()) : await readLimited(res, max);

    return {
      status: res.status,
      bytes,
      json: () => JSON.parse(new TextDecoder().decode(bytes)),
    };
  },
};

export const MAX_BLOB_BYTES = 256 * 1024 * 1024;
const SEAL_OVERHEAD = 1 + 24 + 16;

export class Api {
  constructor(private http: Http, private base: string, private auth: Auth | null) {}

  private url(path2: string): string {
    return this.base.replace(/\/+$/, "") + path2;
  }

  /** Sends with the current session. On 401 it logs in again and retries one time. */
  private async call(method: string, path: string, body?: Uint8Array | string, maxBytes?: number): Promise<HttpResponse> {
    for (let fresh = false; ; fresh = true) {
      const headers: Record<string, string> = this.auth ? { authorization: `Bearer ${await this.auth.session(fresh)}` } : {};
      const res4 = await this.http.request(method, this.url(path), { headers, body, maxBytes });

      if (res4.status !== 401 || !this.auth || fresh) return res4;
    }
  }

  async getVault(): Promise<{ initialized: boolean; salt: string | null; kdf: { opslimit: number; memlimit: number } | null; key_check: string | null }> {
    const res3 = await this.call("GET", "/vault");

    if (res3.status !== 200) throw new Error(`vault request failed (${res3.status})`);

    return res3.json();
  }

  async putVault(val: { salt: string; kdf: { opslimit: number; memlimit: number }; key_check: string }): Promise<boolean> {
    const res2 = await this.call("PUT", "/vault", JSON.stringify(val));

    if (res2.status === 409) return false;

    if (res2.status !== 204) throw new Error(`vault init failed (${res2.status})`);

    return true;
  }

  async putBlob(hash: string, data: Uint8Array): Promise<void> {
    const head = await this.call("HEAD", `/blob/${hash}`);

    if (head.status === 200) return;

    const result = await this.call("PUT", `/blob/${hash}`, data);

    if (result.status !== 204) throw new Error(`blob upload failed (${result.status})`);
  }

  async getBlob(hash: string, maxBytes = MAX_BLOB_BYTES): Promise<Uint8Array> {
    const res = await this.call("GET", `/blob/${hash}`, undefined, maxBytes + SEAL_OVERHEAD);

    if (res.status !== 200) throw new Error(`blob download failed (${res.status})`);

    return res.bytes;
  }
}
