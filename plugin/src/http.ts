import type { Auth } from "./auth";
import { ENVELOPE_OVERHEAD, MAX_BLOB_BYTES, ROUTE } from "./protocol-constants";

export interface HttpResponse {
  status: number;
  bytes: Uint8Array;
  json(): any;
}

export interface Http {
  request(
    method: string,
    url: string,
    opts?: { headers?: Record<string, string>; body?: Uint8Array | string; maxBytes?: number },
  ): Promise<HttpResponse>;
}

function tooLarge(max: number): Error {
  return new Error(`response is larger than ${max} bytes`);
}

async function readLimited(response: Response, max: number): Promise<Uint8Array> {
  const body = response.body!;

  if (Number(response.headers.get("content-length") ?? 0) > max) {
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

  const bodyBytes = new Uint8Array(size);
  let at = 0;

  for (const chunk of chunks) {
    bodyBytes.set(chunk, at);
    at += chunk.length;
  }

  return bodyBytes;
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
    const response = await fetch(url, { method, headers, body });
    const max = opts?.maxBytes;
    const bodyBytes =
      max === undefined || !response.body
        ? new Uint8Array(await response.arrayBuffer())
        : await readLimited(response, max);

    return {
      status: response.status,
      bytes: bodyBytes,
      json: () => JSON.parse(new TextDecoder().decode(bodyBytes)),
    };
  },
};

export class Api {
  constructor(
    private http: Http,
    private base: string,
    private auth: Auth | null,
  ) {}

  private url(path: string): string {
    return this.base.replace(/\/+$/, "") + path;
  }

  /** Sends with the current session. On 401 it logs in again and retries one time. */
  private async call(
    method: string,
    path: string,
    body?: Uint8Array | string,
    maxBytes?: number,
  ): Promise<HttpResponse> {
    for (let fresh = false; ; fresh = true) {
      const headers: Record<string, string> = this.auth
        ? { authorization: `Bearer ${await this.auth.session(fresh)}` }
        : {};
      const response = await this.http.request(method, this.url(path), { headers, body, maxBytes });

      if (response.status !== 401 || !this.auth || fresh) return response;
    }
  }

  async getVault(): Promise<{
    initialized: boolean;
    salt: string | null;
    kdf: { opslimit: number; memlimit: number } | null;
    key_check: string | null;
  }> {
    const response = await this.call("GET", ROUTE.VAULT);

    if (response.status !== 200) throw new Error(`vault request failed (${response.status})`);

    return response.json();
  }

  async putVault(vault: {
    salt: string;
    kdf: { opslimit: number; memlimit: number };
    key_check: string;
  }): Promise<boolean> {
    const response = await this.call("PUT", ROUTE.VAULT, JSON.stringify(vault));

    if (response.status === 409) return false;

    if (response.status !== 204) throw new Error(`vault init failed (${response.status})`);

    return true;
  }

  async putBlob(blobHash: string, blobBytes: Uint8Array): Promise<void> {
    const head = await this.call("HEAD", `${ROUTE.BLOB_PREFIX}${blobHash}`);

    if (head.status === 200) return;

    const response = await this.call("PUT", `${ROUTE.BLOB_PREFIX}${blobHash}`, blobBytes);

    if (response.status !== 204) throw new Error(`blob upload failed (${response.status})`);
  }

  async getBlob(blobHash: string, maxBytes = MAX_BLOB_BYTES): Promise<Uint8Array> {
    const response = await this.call("GET", `${ROUTE.BLOB_PREFIX}${blobHash}`, undefined, maxBytes + ENVELOPE_OVERHEAD);

    if (response.status !== 200) throw new Error(`blob download failed (${response.status})`);

    return response.bytes;
  }
}
