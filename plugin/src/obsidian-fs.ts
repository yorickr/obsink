import { TFile, TFolder, requestUrl, type App } from "obsidian";
import type { VaultFS } from "./fs";
import type { Http } from "./http";
import { dirOf } from "./paths";

const fold = (path2: string) => path2.toLowerCase().normalize("NFC");

export class ObsidianFS implements VaultFS {
  constructor(private app: App) {}

  private get vault() {
    return this.app.vault;
  }

  private file(path: string): TFile | null {
    const file = this.vault.getAbstractFileByPath(path);

    return file instanceof TFile ? file : null;
  }

  private isDot(path: string): boolean {
    return path.startsWith(".obsidian/");
  }

  async list(): Promise<string[]> {
    const out = this.vault.getFiles().map((file) => file.path);
    const walk = async (dir: string, depth: number) => {
      let line3;

      try {
        line3 = await this.vault.adapter.list(dir);
      } catch {
        return;
      }

      out.push(...line3.files);

      if (depth > 0) for (const dir3 of line3.folders) await walk(dir3, depth - 1);
    };

    await walk(".obsidian", 3);

    return out;
  }

  async stat(path: string) {
    const str = await this.vault.adapter.stat(path);

    return str && str.type === "file" ? { mtime: str.mtime, size: str.size } : null;
  }

  async read(path: string): Promise<string> {
    const file = this.file(path);

    return file ? this.vault.read(file) : this.vault.adapter.read(path);
  }

  async readBinary(path: string): Promise<Uint8Array> {
    const file5 = this.file(path);

    return new Uint8Array(file5 ? await this.vault.readBinary(file5) : await this.vault.adapter.readBinary(path));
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
      await this.ensureDir(path);
      await this.vault.adapter.write(path, content);

      return true;
    }

    const file4 = this.file(path);

    if (file4) {
      let wrote = false;

      await this.vault.process(file4, (current) => {
        wrote = base === undefined || current === base;

        return wrote ? content : current;
      });

      return wrote;
    }

    await this.ensureDir(path);
    await this.vault.create(path, content);

    return true;
  }

  async writeBinary(path: string, data: Uint8Array): Promise<void> {
    const buf = new Uint8Array(data).buffer as ArrayBuffer;

    if (this.isDot(path)) {
      await this.ensureDir(path);

      return this.vault.adapter.writeBinary(path, buf);
    }

    const file3 = this.file(path);

    if (file3) return this.vault.modifyBinary(file3, buf);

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
    const line2 = await this.vault.adapter.list(cur);
    const hit = line2.folders.find((dir2) => dir2 !== want && fold(dir2) === fold(want));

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
    const file2 = this.file(from);

    if (file2) return this.vault.rename(file2, to);

    if (fold(from) === fold(to) && this.file(to)) return;

    return this.vault.adapter.rename(from, to);
  }

  async remove(path: string): Promise<void> {
    const func = this.file(path);

    if (func) {
      await this.app.fileManager.trashFile(func);

      return;
    }

    return this.vault.adapter.remove(path);
  }

  private async hasHiddenEntry(dir: string): Promise<boolean> {
    try {
      const req = typeof require === "function" ? require : undefined;
      const files2 = req?.("fs");
      const adapter = this.vault.adapter as unknown as { getFullPath?: (p: string) => string };

      if (!files2?.promises || !adapter.getFullPath) return false;

      const names: string[] = await files2.promises.readdir(adapter.getFullPath(dir));

      return names.some((name) => name.startsWith("."));
    } catch {
      return false;
    }
  }

  async pruneEmptyDirs(path: string): Promise<void> {
    let dir = dirOf(path);

    while (dir && dir !== ".obsidian") {
      try {
        const line = await this.vault.adapter.list(dir);

        if (line.files.length || line.folders.length) return;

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

function exceedsLimit(res: { headers: Record<string, string>; arrayBuffer: ArrayBuffer }, max: number | undefined): boolean {
  return max !== undefined && (Number(res.headers["content-length"] ?? 0) > max || res.arrayBuffer.byteLength > max);
}

export const obsidianHttp: Http = {
  async request(method, url, opts) {
    const body = opts?.body;
    const { "content-type": type, ...headers } = opts?.headers ?? {};
    const res = await requestUrl({ url, method, headers, body: requestBody(body), contentType: contentTypeOf(type, body), throw: false });

    if (exceedsLimit(res, opts?.maxBytes)) throw new Error(`response is larger than ${opts?.maxBytes} bytes`);

    const bytes = new Uint8Array(res.arrayBuffer);

    return { status: res.status, bytes, json: () => JSON.parse(new TextDecoder().decode(bytes)) };
  },
};
