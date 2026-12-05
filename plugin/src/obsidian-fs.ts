import { TFile, TFolder, requestUrl, type App } from "obsidian";
import type { VaultFS } from "./fs";
import type { Http } from "./http";
import { dirOf } from "./paths";

const fold = (p: string) => p.toLowerCase().normalize("NFC");

export class ObsidianFS implements VaultFS {
  constructor(private app: App) {}

  private get vault() {
    return this.app.vault;
  }

  private file(path: string): TFile | null {
    const f = this.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? f : null;
  }

  private isDot(path: string): boolean {
    return path.startsWith(".obsidian/");
  }

  async list(): Promise<string[]> {
    const out = this.vault.getFiles().map((f) => f.path);
    const walk = async (dir: string, depth: number) => {
      let l;
      try {
        l = await this.vault.adapter.list(dir);
      } catch {
        return;
      }
      out.push(...l.files);
      if (depth > 0) for (const d of l.folders) await walk(d, depth - 1);
    };
    await walk(".obsidian", 3);
    return out;
  }

  async stat(path: string) {
    const s = await this.vault.adapter.stat(path);
    return s && s.type === "file" ? { mtime: s.mtime, size: s.size } : null;
  }

  async read(path: string): Promise<string> {
    const f = this.file(path);
    return f ? this.vault.read(f) : this.vault.adapter.read(path);
  }

  async readBinary(path: string): Promise<Uint8Array> {
    const f = this.file(path);
    return new Uint8Array(f ? await this.vault.readBinary(f) : await this.vault.adapter.readBinary(path));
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
    const f = this.file(path);
    if (f) {
      let wrote = false;
      await this.vault.process(f, (current) => {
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
    const f = this.file(path);
    if (f) return this.vault.modifyBinary(f, buf);
    await this.ensureDir(path);
    await this.vault.createBinary(path, buf);
  }

  private async fixDirCase(path: string): Promise<void> {
    const segs = dirOf(path).split("/").filter(Boolean);
    let cur = "";
    for (const seg of segs) {
      const want = cur ? `${cur}/${seg}` : seg;
      let actual = want;
      try {
        const l = await this.vault.adapter.list(cur);
        const hit = l.folders.find((d) => d !== want && fold(d) === fold(want));
        if (hit) {
          actual = hit;
          const folder = this.vault.getAbstractFileByPath(hit);
          const tmp = `${hit}.obsink-case-${Date.now()}`;
          if (folder instanceof TFolder) {
            await this.vault.rename(folder, tmp);
            const moved = this.vault.getAbstractFileByPath(tmp);
            if (moved) await this.vault.rename(moved, want);
          } else {
            await this.vault.adapter.rename(hit, tmp);
            await this.vault.adapter.rename(tmp, want);
          }
          actual = want;
        }
      } catch {
        return;
      }
      cur = actual;
    }
  }

  async rename(from: string, to: string): Promise<void> {
    await this.fixDirCase(to);
    await this.ensureDir(to);
    const f = this.file(from);
    if (f) return this.vault.rename(f, to);
    if (fold(from) === fold(to) && this.file(to)) return;
    return this.vault.adapter.rename(from, to);
  }

  async remove(path: string): Promise<void> {
    const f = this.file(path);
    if (f) {
      await this.app.fileManager.trashFile(f);
      return;
    }
    return this.vault.adapter.remove(path);
  }

  private async hasHiddenEntry(dir: string): Promise<boolean> {
    try {
      const req = typeof require === "function" ? require : undefined;
      const fs = req?.("fs");
      const adapter = this.vault.adapter as unknown as { getFullPath?: (p: string) => string };
      if (!fs?.promises || !adapter.getFullPath) return false;
      const names: string[] = await fs.promises.readdir(adapter.getFullPath(dir));
      return names.some((n) => n.startsWith("."));
    } catch {
      return false;
    }
  }

  async pruneEmptyDirs(path: string): Promise<void> {
    let dir = dirOf(path);
    while (dir && dir !== ".obsidian") {
      try {
        const l = await this.vault.adapter.list(dir);
        if (l.files.length || l.folders.length) return;
        if (await this.hasHiddenEntry(dir)) return;
        await this.vault.adapter.rmdir(dir, true);
      } catch {
        return;
      }
      dir = dirOf(dir);
    }
  }
}

export const obsidianHttp: Http = {
  async request(method, url, opts) {
    const body = opts?.body;
    const { "content-type": type, ...headers } = opts?.headers ?? {};
    const r = await requestUrl({
      url,
      method,
      headers,
      body: typeof body === "string" ? body : body ? (new Uint8Array(body).buffer as ArrayBuffer) : undefined,
      contentType: type ?? (typeof body === "string" ? "application/json" : body ? "application/octet-stream" : undefined),
      throw: false,
    });
    const max = opts?.maxBytes;
    if (max !== undefined && (Number(r.headers["content-length"] ?? 0) > max || r.arrayBuffer.byteLength > max)) throw new Error(`response is larger than ${max} bytes`);
    const bytes = new Uint8Array(r.arrayBuffer);
    return { status: r.status, bytes, json: () => JSON.parse(new TextDecoder().decode(bytes)) };
  },
};
