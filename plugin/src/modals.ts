import { Modal, Notice, type App } from "obsidian";
import type { ActivityEvent, ConflictChoice, FileInfo, PendingConflict, SyncEngine, VersionInfo } from "./engine";
import { diffLines } from "./linediff";
import { auditText, type AuditEntry } from "./audit";

function css(elem: HTMLElement, str: Partial<CSSStyleDeclaration>): void {
  Object.assign(elem.style, str);
}

function stamp(sec: number): string {
  return new Date(sec).toLocaleString();
}

function eventText(err: ActivityEvent): string {
  const parts = [new Date(err.time).toLocaleTimeString(), err.kind];

  if (err.path) parts.push(err.path);

  if (err.size !== undefined) parts.push(`${err.size} bytes`);

  if (err.seq !== undefined) parts.push(`seq ${err.seq}`);

  if (err.message) parts.push(err.message);

  return parts.join("  ");
}

function eventRow(parent: HTMLElement, err: ActivityEvent): void {
  const row = parent.createDiv({ text: eventText(err) });

  css(row, { fontFamily: "var(--font-monospace)", fontSize: "var(--font-smallest)", padding: "2px 0", whiteSpace: "pre-wrap", wordBreak: "break-all" });

  if (err.kind === "error") row.style.color = "var(--text-error)";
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
      const second = tabs.createEl("button", { text: label });

      second.addEventListener("click", () => {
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
    const list = this.events().filter((err) => !this.errorsOnly || err.kind === "error");

    if (!list.length) this.listEl.createDiv({ text: "No events" });

    for (const err of list) eventRow(this.listEl, err);
  }

  private renderShared(elem: HTMLElement): void {
    const token = ++this.token;

    elem.empty();
    elem.createDiv({ text: "Loading" });
    this.shared().then(
      (rows) => {
        if (token !== this.token || this.tab !== "shared") return;

        elem.empty();
        const list = rows.filter((err) => !this.errorsOnly || err.kind === "error" || err.kind === "auth_fail" || err.kind === "reauth_fail");

        if (!list.length) elem.createDiv({ text: "No events" });

        for (const err of list) {
          const row = elem.createDiv({ text: auditText(err) });

          css(row, { fontFamily: "var(--font-monospace)", fontSize: "var(--font-smallest)", padding: "2px 0", whiteSpace: "pre-wrap", wordBreak: "break-all" });

          if (err.kind === "error" || err.kind === "auth_fail" || err.kind === "reauth_fail") row.style.color = "var(--text-error)";
        }
      },
      (err) => {
        if (token === this.token) elem.setText("Cannot load the audit log: " + (err as Error).message);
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
    const elem5 = this.contentEl;

    elem5.createEl("p", { text: i.path });
    const table = elem5.createEl("table");
    const row = (key: string, val3: string) => {
      const trace = table.createEl("tr");

      trace.createEl("td", { text: key });
      trace.createEl("td", { text: val3 });
    };

    row("Type", i.type);
    row("State", i.state);
    row("Server sequence reached", i.cursor === null ? "none" : String(i.cursor));
    row("Last snapshot", i.snapshot === null ? "none" : String(i.snapshot));
    elem5.createEl("h4", { text: "Server versions" });

    if (i.versionsError) elem5.createDiv({ text: `Cannot list versions: ${i.versionsError}` });
    else if (!i.versions.length) elem5.createDiv({ text: "No versions" });

    for (const val2 of [...i.versions].reverse()) elem5.createDiv({ text: `${stamp(val2.created * 1000)}  ${val2.size} bytes  seq ${val2.upto}` });

    elem5.createEl("h4", { text: "Recent activity" });

    if (!i.events.length) elem5.createDiv({ text: "No events" });

    for (const err of i.events) eventRow(elem5, err);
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

    for (const value of [...this.versions].reverse()) {
      const item = this.listEl.createDiv({ text: `${stamp(value.created * 1000)} (${value.size} bytes)` });

      css(item, { padding: "4px 6px", cursor: "pointer", borderRadius: "var(--radius-s)" });

      if (value.upto === this.selected) item.style.background = "var(--background-modifier-hover)";

      item.addEventListener("click", () => void this.select(value.upto));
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
    } catch (entry) {
      if (token !== this.token) return;

      this.diffEl?.empty();
      const err = this.diffEl?.createDiv({ text: (entry as Error).message });

      if (err) err.style.color = "var(--text-error)";
    }
  }

  private showDiff(current: string, old: string): void {
    const elem4 = this.diffEl;

    if (!elem4) return;

    elem4.empty();
    const lines = diffLines(current, old);

    if (current === old) {
      elem4.createDiv({ text: "This version is the same as the current file" });

      if (this.button) this.button.disabled = true;

      return;
    }

    if (this.button) this.button.disabled = false;

    for (const line2 of lines) {
      const mark = line2.op === "add" ? "+ " : line2.op === "remove" ? "- " : "  ";
      const row = elem4.createDiv({ text: mark + line2.text });

      css(row, { fontFamily: "var(--font-monospace)", fontSize: "var(--font-smallest)", whiteSpace: "pre-wrap", wordBreak: "break-all" });

      if (line2.op === "add") row.style.background = "var(--background-modifier-success)";

      if (line2.op === "remove") row.style.background = "var(--background-modifier-error)";
    }
  }

  private async restore(): Promise<void> {
    if (this.selected === null) return;

    try {
      await this.engine.restoreVersion(this.path, this.selected);
      new Notice("Restored " + this.path);
      this.close();
    } catch (err5) {
      new Notice("Restore failed: " + (err5 as Error).message);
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

    for (const file2 of this.files) {
      const row = list.createDiv();

      css(row, { display: "flex", gap: "8px", alignItems: "center", padding: "4px 0" });
      const name = row.createDiv({ text: file2.path });

      css(name, { flex: "1", wordBreak: "break-all" });
      const btn = row.createEl("button", { text: "Restore" });

      btn.addEventListener("click", () => {
        btn.disabled = true;
        void this.engine.restoreDeleted(file2.file).then(
          (path) => {
            new Notice("Restored " + path);
            this.close();
          },
          (err4) => {
            btn.disabled = false;
            new Notice("Restore failed: " + (err4 as Error).message);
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

    for (const val of this.versions) {
      const row = list.createDiv();

      css(row, { display: "flex", gap: "8px", alignItems: "center", padding: "4px 0" });
      const label = row.createDiv({ text: `${stamp(val.created * 1000)}, ${val.device ?? "unknown device"} (${val.size} bytes)` });

      css(label, { flex: "1" });
      const btn = row.createEl("button", { text: "Restore" });

      btn.addEventListener("click", () => {
        btn.disabled = true;
        void this.engine.restoreBlobVersion(this.path, val.rev).then(
          () => {
            new Notice("Restored " + this.path);
            this.close();
          },
          (err3) => {
            btn.disabled = false;
            new Notice("Restore failed: " + (err3 as Error).message);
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
    const elem3 = this.contentEl;

    elem3.empty();
    const list = this.engine.pendingConflicts();

    if (!list.length) {
      elem3.createDiv({ text: "No pending conflicts" });

      return;
    }

    if (this.index >= list.length) this.index = 0;

    const chunk = list[this.index];

    elem3.createDiv({ text: `${this.index + 1} of ${list.length}: ${chunk.origPath}` });
    elem3.createDiv({ text: `Mine is ${chunk.path}. Theirs is ${chunk.origPath}.` });
    const diffEl = elem3.createDiv();

    css(diffEl, { maxHeight: "50vh", overflow: "auto", margin: "8px 0" });
    const row = elem3.createDiv({ cls: "modal-button-container" });
    const choices: [string, ConflictChoice][] = [["Keep mine", "mine"], ["Keep theirs", "theirs"], ["Keep both", "both"]];

    for (const [label, choice] of choices) {
      row.createEl("button", { text: label }).addEventListener("click", () => void this.resolve(chunk, choice));
    }

    await this.renderDiff(diffEl, chunk, token);
  }

  private async renderDiff(diffEl: HTMLElement, chunk: ReturnType<SyncEngine["pendingConflicts"]>[number], token: number): Promise<void> {
    try {
      if (chunk.kind === "blob") {
        const i = await this.engine.conflictInfo(chunk.file);

        if (token !== this.token) return;

        diffEl.createDiv({ text: `Mine: ${i.mine.device}, ${new Date(i.mine.mtime).toLocaleString()}, ${i.mine.size} bytes` });
        diffEl.createDiv({ text: `Theirs: ${i.theirs.device ?? "another device"}, ${i.theirs.size} bytes` });

        return;
      }

      const time2 = await this.engine.conflictTexts(chunk.file);

      if (token !== this.token) return;

      this.showDiff(diffEl, time2.theirs, time2.mine);
    } catch (err2) {
      if (token !== this.token) return;

      diffEl.setText((err2 as Error).message);
    }
  }

  private showDiff(elem2: HTMLElement, theirs: string, mine: string): void {
    for (const line of diffLines(theirs, mine)) {
      const mark = line.op === "add" ? "+ " : line.op === "remove" ? "- " : "  ";
      const row = elem2.createDiv({ text: mark + line.text });

      css(row, { fontFamily: "var(--font-monospace)", fontSize: "var(--font-smallest)", whiteSpace: "pre-wrap", wordBreak: "break-all" });

      if (line.op === "add") row.style.background = "var(--background-modifier-success)";

      if (line.op === "remove") row.style.background = "var(--background-modifier-error)";
    }
  }

  private async resolve(ctx: PendingConflict, choice: ConflictChoice): Promise<void> {
    try {
      await this.engine.resolveConflict(ctx.file, choice);
    } catch (entry) {
      new Notice("Resolve failed: " + (entry as Error).message);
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
    const elem = this.contentEl;

    elem.empty();
    const list = this.engine.pendingOldCopies();

    if (!list.length) {
      elem.createDiv({ text: "No pending files" });

      return;
    }

    elem.createEl("p", { text: "These files have the same content as files deleted on the server. They are not synced until you choose." });

    for (const func of list) {
      const row = elem.createDiv({ cls: "modal-button-container" });

      row.createSpan({ text: func.path });
      const choices: [string, "remove" | "keep"][] = [["Remove local copy", "remove"], ["Keep and sync as new file", "keep"]];

      for (const [label, choice] of choices) {
        row.createEl("button", { text: label }).addEventListener("click", () => void this.resolve(func.path, choice));
      }
    }
  }

  private async resolve(path: string, choice: "remove" | "keep"): Promise<void> {
    try {
      await this.engine.resolveOldCopy(path, choice);
    } catch (event) {
      new Notice("Resolve failed: " + (event as Error).message);
    }

    this.render();
  }
}

/** An in-app yes/no question. The native `confirm()` takes the focus away from the Obsidian window. */
export function ask(app: App, text: string, action: string): Promise<boolean> {
  return new Promise((resolve) => {
    let answer = false;
    const msg = new Modal(app);

    msg.contentEl.createEl("p", { text });
    const row = msg.contentEl.createDiv({ cls: "modal-button-container" });

    row.createEl("button", { text: "Cancel" }).onclick = () => msg.close();
    const ok = row.createEl("button", { text: action, cls: "mod-warning" });

    ok.onclick = () => {
      answer = true;
      msg.close();
    };

    msg.onClose = () => resolve(answer);
    msg.open();
  });
}
