import { TFile, TFolder, requestUrl, type App } from "obsidian";
import type { VaultFS } from "./fs";
import type { Http } from "./http";
import { dirOf } from "./paths";
import type { ObsidianInternals } from "./obsidian-internals";

const fold = (path: string) => path.toLowerCase().normalize("NFC");

export class ObsidianFS implements VaultFS {
  constructor(
    private app: App,
    private internals: ObsidianInternals,
  ) {}

  private get vault() {
    return this.app.vault;
  }

  private file(path: string): TFile | null {
    const file = this.vault.getAbstractFileByPath(path);

    return file instanceof TFile ? file : null;
  }

  private isDot(path: string): boolean {
    return path.startsWith(`${this.vault.configDir}/`);
  }

  async list(): Promise<string[]> {
    const out = this.vault.getFiles().map((file) => file.path);
    const walk = async (dir: string, depth: number) => {
      const line = await this.vault.adapter.list(dir);

      out.push(...line.files);

      if (depth > 0) for (const folder of line.folders) await walk(folder, depth - 1);
    };

    await walk(this.vault.configDir, 3);

    return out;
  }

  async stat(path: string) {
    const fileStat = await this.vault.adapter.stat(path);

    return fileStat && fileStat.type === "file" ? { mtime: fileStat.mtime, size: fileStat.size } : null;
  }

  async read(path: string): Promise<string> {
    const file = this.file(path);

    return file ? this.vault.read(file) : this.vault.adapter.read(path);
  }

  async readBinary(path: string): Promise<Uint8Array> {
    const file = this.file(path);

    return new Uint8Array(file ? await this.vault.readBinary(file) : await this.vault.adapter.readBinary(path));
  }

  private async ensureDir(path: string): Promise<void> {
    const dir = dirOf(path);

    if (!dir || (await this.vault.adapter.exists(dir))) return;

    await this.ensureDir(dir);

    if (this.isDot(path)) await this.vault.adapter.mkdir(dir);
    else await this.vault.createFolder(dir).catch(() => {});
  }

  async write(path: string, content: string, base?: string): Promise<boolean> {
    if (this.isDot(path)) {
      if (
        base !== undefined &&
        (await this.vault.adapter.exists(path)) &&
        (await this.vault.adapter.read(path)) !== base
      )
        return false;

      await this.ensureDir(path);
      await this.vault.adapter.write(path, content);

      return true;
    }

    const file = this.file(path);

    if (file) {
      let wrote = false;

      await this.vault.process(file, (current) => {
        wrote = base === undefined || current === base;

        return wrote ? content : current;
      });

      return wrote;
    }

    await this.ensureDir(path);
    await this.vault.create(path, content);

    return true;
  }

  async writeBinary(path: string, blobBytes: Uint8Array): Promise<void> {
    const buf = new Uint8Array(blobBytes).buffer as ArrayBuffer;

    if (this.isDot(path)) {
      await this.ensureDir(path);

      return this.vault.adapter.writeBinary(path, buf);
    }

    const file = this.file(path);

    if (file) return this.vault.modifyBinary(file, buf);

    await this.ensureDir(path);
    await this.vault.createBinary(path, buf);
  }

  /** Renames the folder `hit` to `want` through a temporary name. */
  private async renameFolder(hit: string, want: string): Promise<void> {
    const folder = this.vault.getAbstractFileByPath(hit);
    const tmp = `${hit}.obsink-case-${Date.now()}`;

    if (!(folder instanceof TFolder)) {
      await this.vault.adapter.rename(hit, tmp);
      await this.vault.adapter.rename(tmp, want);

      return;
    }

    await this.vault.rename(folder, tmp);
    const moved = this.vault.getAbstractFileByPath(tmp);

    if (moved) await this.vault.rename(moved, want);
  }

  /** Fixes the case of one folder segment. Returns the path that exists now. */
  private async fixSegmentCase(cur: string, want: string): Promise<string> {
    const listedFiles = await this.vault.adapter.list(cur);
    const hit = listedFiles.folders.find((folder) => folder !== want && fold(folder) === fold(want));

    if (!hit) return want;

    await this.renameFolder(hit, want);

    return want;
  }

  private async fixDirCase(path: string): Promise<void> {
    const segs = dirOf(path).split("/").filter(Boolean);
    let cur = "";

    for (const seg of segs) {
      const want = cur ? `${cur}/${seg}` : seg;

      try {
        cur = await this.fixSegmentCase(cur, want);
      } catch {
        return;
      }
    }
  }

  async rename(from: string, to: string): Promise<void> {
    await this.fixDirCase(to);
    await this.ensureDir(to);
    const file = this.file(from);

    if (file) return this.vault.rename(file, to);

    if (fold(from) === fold(to) && this.file(to)) return;

    return this.vault.adapter.rename(from, to);
  }

  async remove(path: string): Promise<void> {
    const file = this.file(path);

    if (file) {
      await this.app.fileManager.trashFile(file);

      return;
    }

    return this.vault.adapter.remove(path);
  }

  private async hasHiddenEntry(dir: string): Promise<boolean> {
    try {
      const req = typeof require === "function" ? require : undefined;
      const nodeFs = req?.("fs");
      const fullPath = this.internals.fullPath(dir);

      if (!nodeFs?.promises || fullPath === null) return false;

      const names: string[] = await nodeFs.promises.readdir(fullPath);

      return names.some((name) => name.startsWith("."));
    } catch {
      return false;
    }
  }

  async pruneEmptyDirs(path: string): Promise<void> {
    let dir = dirOf(path);

    while (dir && dir !== this.vault.configDir) {
      try {
        const listedFiles = await this.vault.adapter.list(dir);

        if (listedFiles.files.length || listedFiles.folders.length) return;

        if (await this.hasHiddenEntry(dir)) return;

        await this.vault.adapter.rmdir(dir, true);
      } catch {
        return;
      }

      dir = dirOf(dir);
    }
  }
}

function requestBody(body: Uint8Array | string | undefined): string | ArrayBuffer | undefined {
  if (typeof body === "string") return body;

  return body ? (new Uint8Array(body).buffer as ArrayBuffer) : undefined;
}

function contentTypeOf(type: string | undefined, body: Uint8Array | string | undefined): string | undefined {
  if (type !== undefined) return type;

  if (typeof body === "string") return "application/json";

  return body ? "application/octet-stream" : undefined;
}

function exceedsLimit(
  response: { headers: Record<string, string>; arrayBuffer: ArrayBuffer },
  max: number | undefined,
): boolean {
  return (
    max !== undefined &&
    (Number(response.headers["content-length"] ?? 0) > max || response.arrayBuffer.byteLength > max)
  );
}

export const obsidianHttp: Http = {
  async request(method, url, opts) {
    const body = opts?.body;
    const { "content-type": type, ...headers } = opts?.headers ?? {};
    const requestUrlResponse = await requestUrl({
      url,
      method,
      headers,
      body: requestBody(body),
      contentType: contentTypeOf(type, body),
      throw: false,
    });

    if (exceedsLimit(requestUrlResponse, opts?.maxBytes))
      throw new Error(`response is larger than ${opts?.maxBytes} bytes`);

    const blobBytes = new Uint8Array(requestUrlResponse.arrayBuffer);

    return {
      status: requestUrlResponse.status,
      bytes: blobBytes,
      json: () => JSON.parse(new TextDecoder().decode(blobBytes)),
    };
  },
};
