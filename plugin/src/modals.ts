import { Modal, Notice, type App } from "obsidian";
import type { ActivityEvent, ConflictChoice, FileInfo, PendingConflict, SyncEngine, VersionInfo } from "./engine";
import { diffLines } from "./linediff";
import { auditText, type AuditEntry } from "./audit";

function css(el: HTMLElement, s: Partial<CSSStyleDeclaration>): void {
  Object.assign(el.style, s);
}

function stamp(sec: number): string {
  return new Date(sec).toLocaleString();
}

function eventText(e: ActivityEvent): string {
  const parts = [new Date(e.time).toLocaleTimeString(), e.kind];
  if (e.path) parts.push(e.path);
  if (e.size !== undefined) parts.push(`${e.size} bytes`);
  if (e.seq !== undefined) parts.push(`seq ${e.seq}`);
  if (e.message) parts.push(e.message);
  return parts.join("  ");
}

function eventRow(parent: HTMLElement, e: ActivityEvent): void {
  const row = parent.createDiv({ text: eventText(e) });
  css(row, { fontFamily: "var(--font-monospace)", fontSize: "var(--font-smallest)", padding: "2px 0", whiteSpace: "pre-wrap", wordBreak: "break-all" });
  if (e.kind === "error") row.style.color = "var(--text-error)";
}

export class ActivityModal extends Modal {
  private errorsOnly = false;
  private tab: "local" | "shared";
  private token = 0;
  private listEl: HTMLElement | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private off: (() => void) | null = null;

  constructor(
    app: App,
    private events: () => ActivityEvent[],
    private subscribe: (fn: () => void) => () => void,
    private shared: () => Promise<AuditEntry[]>,
    tab: "local" | "shared" = "local",
  ) {
    super(app);
    this.tab = tab;
  }

  onOpen(): void {
    this.titleEl.setText("Sync activity");
    css(this.modalEl, { width: "min(1000px, 95vw)", maxWidth: "95vw", height: "min(800px, 90vh)", maxHeight: "90vh", display: "flex", flexDirection: "column" });
    css(this.contentEl, { flex: "1", minHeight: "0", display: "flex", flexDirection: "column" });
    const tabs = this.contentEl.createDiv();
    css(tabs, { display: "flex", flexWrap: "wrap", gap: "8px", marginBottom: "8px" });
    for (const [id, label] of [["local", "This device"], ["shared", "Shared audit log"]] as const) {
      const b = tabs.createEl("button", { text: label });
      b.addEventListener("click", () => {
        this.tab = id;
        this.render();
      });
    }
    const bar = this.contentEl.createEl("label");
    const box = bar.createEl("input", { type: "checkbox" });
    bar.createSpan({ text: " Errors only" });
    box.addEventListener("change", () => {
      this.errorsOnly = box.checked;
      this.render();
    });
    this.listEl = this.contentEl.createDiv();
    css(this.listEl, { flex: "1", minHeight: "0", overflowY: "auto", marginTop: "8px" });
    this.render();
    this.off = this.subscribe(() => this.schedule());
  }

  onClose(): void {
    this.off?.();
    this.off = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.contentEl.empty();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.render();
    }, 250);
  }

  private render(): void {
    if (!this.listEl) return;
    if (this.tab === "shared") return void this.renderShared(this.listEl);
    this.listEl.empty();
    const list = this.events().filter((e) => !this.errorsOnly || e.kind === "error");
    if (!list.length) this.listEl.createDiv({ text: "No events" });
    for (const e of list) eventRow(this.listEl, e);
  }

  private renderShared(el: HTMLElement): void {
    const token = ++this.token;
    el.empty();
    el.createDiv({ text: "Loading" });
    this.shared().then(
      (rows) => {
        if (token !== this.token || this.tab !== "shared") return;
        el.empty();
        const list = rows.filter((e) => !this.errorsOnly || e.kind === "error" || e.kind === "auth_fail" || e.kind === "reauth_fail");
        if (!list.length) el.createDiv({ text: "No events" });
        for (const e of list) {
          const row = el.createDiv({ text: auditText(e) });
          css(row, { fontFamily: "var(--font-monospace)", fontSize: "var(--font-smallest)", padding: "2px 0", whiteSpace: "pre-wrap", wordBreak: "break-all" });
          if (e.kind === "error" || e.kind === "auth_fail" || e.kind === "reauth_fail") row.style.color = "var(--text-error)";
        }
      },
      (e) => {
        if (token === this.token) el.setText("Cannot load the audit log: " + (e as Error).message);
      },
    );
  }
}

export class FileInfoModal extends Modal {
  constructor(
    app: App,
    private info: FileInfo,
  ) {
    super(app);
  }

  onOpen(): void {
    const i = this.info;
    this.titleEl.setText("Sync info");
    const el = this.contentEl;
    el.createEl("p", { text: i.path });
    const table = el.createEl("table");
    const row = (k: string, v: string) => {
      const tr = table.createEl("tr");
      tr.createEl("td", { text: k });
      tr.createEl("td", { text: v });
    };
    row("Type", i.type);
    row("State", i.state);
    row("Server sequence reached", i.cursor === null ? "none" : String(i.cursor));
    row("Last snapshot", i.snapshot === null ? "none" : String(i.snapshot));
    el.createEl("h4", { text: "Server versions" });
    if (i.versionsError) el.createDiv({ text: `Cannot list versions: ${i.versionsError}` });
    else if (!i.versions.length) el.createDiv({ text: "No versions" });
    for (const v of [...i.versions].reverse()) el.createDiv({ text: `${stamp(v.created * 1000)}  ${v.size} bytes  seq ${v.upto}` });
    el.createEl("h4", { text: "Recent activity" });
    if (!i.events.length) el.createDiv({ text: "No events" });
    for (const e of i.events) eventRow(el, e);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class RestoreModal extends Modal {
  private cache = new Map<number, string>();
  private selected: number | null = null;
  private token = 0;
  private listEl: HTMLElement | null = null;
  private diffEl: HTMLElement | null = null;
  private button: HTMLButtonElement | null = null;

  constructor(
    app: App,
    private path: string,
    private versions: VersionInfo[],
    private engine: Pick<SyncEngine, "versionText" | "currentText" | "restoreVersion">,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Restore file to an earlier version");
    css(this.modalEl, { width: "min(1000px, 95vw)" });
    const body = this.contentEl.createDiv();
    css(body, { display: "flex", gap: "12px", height: "60vh" });
    this.listEl = body.createDiv();
    css(this.listEl, { width: "260px", flexShrink: "0", overflowY: "auto", borderRight: "1px solid var(--background-modifier-border)", paddingRight: "8px" });
    const right = body.createDiv();
    css(right, { flex: "1", display: "flex", flexDirection: "column", minWidth: "0" });
    this.diffEl = right.createDiv();
    css(this.diffEl, { flex: "1", overflow: "auto" });
    this.button = right.createEl("button", { text: "Restore this version" });
    this.button.classList.add("mod-cta");
    this.button.disabled = true;
    this.button.addEventListener("click", () => void this.restore());
    this.renderList();
    this.diffEl.setText("Select a version");
  }

  onClose(): void {
    this.token++;
    this.contentEl.empty();
  }

  private renderList(): void {
    if (!this.listEl) return;
    this.listEl.empty();
    for (const v of [...this.versions].reverse()) {
      const item = this.listEl.createDiv({ text: `${stamp(v.created * 1000)} (${v.size} bytes)` });
      css(item, { padding: "4px 6px", cursor: "pointer", borderRadius: "var(--radius-s)" });
      if (v.upto === this.selected) item.style.background = "var(--background-modifier-hover)";
      item.addEventListener("click", () => void this.select(v.upto));
    }
  }

  private async select(upto: number): Promise<void> {
    this.selected = upto;
    const token = ++this.token;
    this.renderList();
    if (this.button) this.button.disabled = true;
    this.diffEl?.setText("Loading");
    try {
      let old = this.cache.get(upto);
      if (old === undefined) {
        old = await this.engine.versionText(this.path, upto);
        this.cache.set(upto, old);
      }
      const current = await this.engine.currentText(this.path);
      if (token !== this.token) return;
      this.showDiff(current, old);
    } catch (e) {
      if (token !== this.token) return;
      this.diffEl?.empty();
      const err = this.diffEl?.createDiv({ text: (e as Error).message });
      if (err) err.style.color = "var(--text-error)";
    }
  }

  private showDiff(current: string, old: string): void {
    const el = this.diffEl;
    if (!el) return;
    el.empty();
    const lines = diffLines(current, old);
    if (current === old) {
      el.createDiv({ text: "This version is the same as the current file" });
      if (this.button) this.button.disabled = true;
      return;
    }
    if (this.button) this.button.disabled = false;
    for (const l of lines) {
      const mark = l.op === "add" ? "+ " : l.op === "remove" ? "- " : "  ";
      const row = el.createDiv({ text: mark + l.text });
      css(row, { fontFamily: "var(--font-monospace)", fontSize: "var(--font-smallest)", whiteSpace: "pre-wrap", wordBreak: "break-all" });
      if (l.op === "add") row.style.background = "var(--background-modifier-success)";
      if (l.op === "remove") row.style.background = "var(--background-modifier-error)";
    }
  }

  private async restore(): Promise<void> {
    if (this.selected === null) return;
    try {
      await this.engine.restoreVersion(this.path, this.selected);
      new Notice("Restored " + this.path);
      this.close();
    } catch (e) {
      new Notice("Restore failed: " + (e as Error).message);
    }
  }
}

export class DeletedModal extends Modal {
  constructor(
    app: App,
    private files: { file: string; path: string }[],
    private engine: Pick<SyncEngine, "restoreDeleted">,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Restore a deleted file");
    const list = this.contentEl.createDiv();
    css(list, { maxHeight: "60vh", overflowY: "auto" });
    for (const f of this.files) {
      const row = list.createDiv();
      css(row, { display: "flex", gap: "8px", alignItems: "center", padding: "4px 0" });
      const name = row.createDiv({ text: f.path });
      css(name, { flex: "1", wordBreak: "break-all" });
      const btn = row.createEl("button", { text: "Restore" });
      btn.addEventListener("click", () => {
        btn.disabled = true;
        void this.engine.restoreDeleted(f.file).then(
          (path) => {
            new Notice("Restored " + path);
            this.close();
          },
          (e) => {
            btn.disabled = false;
            new Notice("Restore failed: " + (e as Error).message);
          },
        );
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class BlobVersionsModal extends Modal {
  constructor(
    app: App,
    private path: string,
    private versions: { rev: number; created: number; device: string | null; size: number }[],
    private engine: Pick<SyncEngine, "restoreBlobVersion">,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Restore " + this.path);
    const list = this.contentEl.createDiv();
    css(list, { maxHeight: "60vh", overflowY: "auto" });
    for (const v of this.versions) {
      const row = list.createDiv();
      css(row, { display: "flex", gap: "8px", alignItems: "center", padding: "4px 0" });
      const label = row.createDiv({ text: `${stamp(v.created * 1000)}, ${v.device ?? "unknown device"} (${v.size} bytes)` });
      css(label, { flex: "1" });
      const btn = row.createEl("button", { text: "Restore" });
      btn.addEventListener("click", () => {
        btn.disabled = true;
        void this.engine.restoreBlobVersion(this.path, v.rev).then(
          () => {
            new Notice("Restored " + this.path);
            this.close();
          },
          (e) => {
            btn.disabled = false;
            new Notice("Restore failed: " + (e as Error).message);
          },
        );
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class ConflictModal extends Modal {
  private index = 0;
  private token = 0;

  constructor(
    app: App,
    private engine: Pick<SyncEngine, "pendingConflicts" | "conflictTexts" | "conflictInfo" | "resolveConflict">,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Sync conflicts");
    css(this.modalEl, { width: "min(1000px, 95vw)" });
    void this.render();
  }

  onClose(): void {
    this.token++;
    this.contentEl.empty();
  }

  private async render(): Promise<void> {
    const token = ++this.token;
    const el = this.contentEl;
    el.empty();
    const list = this.engine.pendingConflicts();
    if (!list.length) {
      el.createDiv({ text: "No pending conflicts" });
      return;
    }
    if (this.index >= list.length) this.index = 0;
    const c = list[this.index];
    el.createDiv({ text: `${this.index + 1} of ${list.length}: ${c.origPath}` });
    el.createDiv({ text: `Mine is ${c.path}. Theirs is ${c.origPath}.` });
    const diffEl = el.createDiv();
    css(diffEl, { maxHeight: "50vh", overflow: "auto", margin: "8px 0" });
    const row = el.createDiv({ cls: "modal-button-container" });
    const choices: [string, ConflictChoice][] = [["Keep mine", "mine"], ["Keep theirs", "theirs"], ["Keep both", "both"]];
    for (const [label, choice] of choices) {
      row.createEl("button", { text: label }).addEventListener("click", () => void this.resolve(c, choice));
    }
    try {
      if (c.kind === "blob") {
        const i = await this.engine.conflictInfo(c.file);
        if (token !== this.token) return;
        diffEl.createDiv({ text: `Mine: ${i.mine.device}, ${new Date(i.mine.mtime).toLocaleString()}, ${i.mine.size} bytes` });
        diffEl.createDiv({ text: `Theirs: ${i.theirs.device ?? "another device"}, ${i.theirs.size} bytes` });
        return;
      }
      const t = await this.engine.conflictTexts(c.file);
      if (token !== this.token) return;
      this.showDiff(diffEl, t.theirs, t.mine);
    } catch (e) {
      if (token !== this.token) return;
      diffEl.setText((e as Error).message);
    }
  }

  private showDiff(el: HTMLElement, theirs: string, mine: string): void {
    for (const l of diffLines(theirs, mine)) {
      const mark = l.op === "add" ? "+ " : l.op === "remove" ? "- " : "  ";
      const row = el.createDiv({ text: mark + l.text });
      css(row, { fontFamily: "var(--font-monospace)", fontSize: "var(--font-smallest)", whiteSpace: "pre-wrap", wordBreak: "break-all" });
      if (l.op === "add") row.style.background = "var(--background-modifier-success)";
      if (l.op === "remove") row.style.background = "var(--background-modifier-error)";
    }
  }

  private async resolve(c: PendingConflict, choice: ConflictChoice): Promise<void> {
    try {
      await this.engine.resolveConflict(c.file, choice);
    } catch (e) {
      new Notice("Resolve failed: " + (e as Error).message);
    }
    await this.render();
  }
}

export class OldCopyModal extends Modal {
  constructor(
    app: App,
    private engine: Pick<SyncEngine, "pendingOldCopies" | "resolveOldCopy">,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Possible old copies");
    this.render();
  }

  private render(): void {
    const el = this.contentEl;
    el.empty();
    const list = this.engine.pendingOldCopies();
    if (!list.length) {
      el.createDiv({ text: "No pending files" });
      return;
    }
    el.createEl("p", { text: "These files have the same content as files deleted on the server. They are not synced until you choose." });
    for (const f of list) {
      const row = el.createDiv({ cls: "modal-button-container" });
      row.createSpan({ text: f.path });
      const choices: [string, "remove" | "keep"][] = [["Remove local copy", "remove"], ["Keep and sync as new file", "keep"]];
      for (const [label, choice] of choices) {
        row.createEl("button", { text: label }).addEventListener("click", () => void this.resolve(f.path, choice));
      }
    }
  }

  private async resolve(path: string, choice: "remove" | "keep"): Promise<void> {
    try {
      await this.engine.resolveOldCopy(path, choice);
    } catch (e) {
      new Notice("Resolve failed: " + (e as Error).message);
    }
    this.render();
  }
}

/** An in-app yes/no question. The native `confirm()` takes the focus away from the Obsidian window. */
export function ask(app: App, text: string, action: string): Promise<boolean> {
  return new Promise((resolve) => {
    let answer = false;
    const m = new Modal(app);
    m.contentEl.createEl("p", { text });
    const row = m.contentEl.createDiv({ cls: "modal-button-container" });
    row.createEl("button", { text: "Cancel" }).onclick = () => m.close();
    const ok = row.createEl("button", { text: action, cls: "mod-warning" });
    ok.onclick = () => {
      answer = true;
      m.close();
    };
    m.onClose = () => resolve(answer);
    m.open();
  });
}
