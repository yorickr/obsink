import { Modal, Notice, type App } from "obsidian";
import type { ActivityEvent, ConflictChoice, Failure, FileInfo, PendingConflict, VersionInfo } from "./engine";
import type { BlobSync } from "./blobs";
import type { Conflicts } from "./conflicts";
import { diffLines } from "./merge";
import { cleanPath } from "./paths";
import { localDeletions, auditText, type AuditEntry } from "./audit";

const MONOSPACE_FONT = "var(--font-monospace)";
const SMALLEST_FONT = "var(--font-smallest)";
const ERROR_COLOR = "var(--text-error)";
const WIDE_MODAL = "min(1000px, 95vw)";
const RESTORE_FAILED = "Restore failed: ";
const BUTTON_ROW_CLASS = "modal-button-container";

function css(element: HTMLElement, styles: Partial<CSSStyleDeclaration>): void {
  Object.assign(element.style, styles);
}

function stamp(sec: number): string {
  return new Date(sec).toLocaleString();
}

function eventText(activityEvent: ActivityEvent): string {
  const parts = [new Date(activityEvent.time).toLocaleTimeString(), activityEvent.kind];

  if (activityEvent.path) parts.push(activityEvent.path);

  if (activityEvent.size !== undefined) parts.push(`${activityEvent.size} bytes`);

  if (activityEvent.seq !== undefined) parts.push(`seq ${activityEvent.seq}`);

  if (activityEvent.message) parts.push(activityEvent.message);

  return parts.join("  ");
}

function eventRow(parent: HTMLElement, activityEvent: ActivityEvent): HTMLElement {
  const row = parent.createDiv({ text: eventText(activityEvent) });

  css(row, {
    fontFamily: MONOSPACE_FONT,
    fontSize: SMALLEST_FONT,
    padding: "2px 0",
    whiteSpace: "pre-wrap",
    wordBreak: "break-all",
  });

  if (activityEvent.kind === "error") row.style.color = ERROR_COLOR;

  return row;
}

export class ActivityModal extends Modal {
  private errorsOnly = false;
  private tab: "local" | "shared";
  private token = 0;
  private listEl: HTMLElement | null = null;
  private newest: ActivityEvent | null = null;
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
    css(this.modalEl, {
      width: WIDE_MODAL,
      maxWidth: "95vw",
      height: "min(800px, 90vh)",
      maxHeight: "90vh",
      display: "flex",
      flexDirection: "column",
    });
    css(this.contentEl, { flex: "1", minHeight: "0", display: "flex", flexDirection: "column" });
    const tabs = this.contentEl.createDiv();

    css(tabs, { display: "flex", flexWrap: "wrap", gap: "8px", marginBottom: "8px" });

    for (const [id, label] of [
      ["local", "This device"],
      ["shared", "Shared audit log"],
    ] as const) {
      const button = tabs.createEl("button", { text: label });

      button.addEventListener("click", () => {
        this.tab = id;
        this.render();
      });
    }

    tabs.createEl("button", { text: "Copy all" }).addEventListener("click", () => {
      if (!this.listEl) return;

      void navigator.clipboard
        .writeText([...this.listEl.children].map((row) => row.textContent).join("\n"))
        .then(() => new Notice("Copied"));
    });

    const bar = this.contentEl.createEl("label");
    const box = bar.createEl("input", { type: "checkbox" });

    bar.createSpan({ text: " Errors only" });
    box.addEventListener("change", () => {
      this.errorsOnly = box.checked;
      this.render();
    });
    this.listEl = this.contentEl.createDiv();
    css(this.listEl, { flex: "1", minHeight: "0", overflowY: "auto", marginTop: "8px", userSelect: "text" });
    this.render();
    this.off = this.subscribe(() => this.append());
  }

  onClose(): void {
    this.off?.();
    this.off = null;
    this.contentEl.empty();
  }

  private filtered(): ActivityEvent[] {
    return this.events().filter((activityEvent) => !this.errorsOnly || activityEvent.kind === "error");
  }

  private append(): void {
    if (!this.listEl || this.tab !== "local") return;

    const events = this.filtered();
    const index = this.newest ? events.indexOf(this.newest) : -1;

    if (index < 0) return this.render();

    for (let i = index - 1; i >= 0; i--) this.listEl.prepend(eventRow(this.listEl, events[i]));

    this.newest = events[0];

    while (this.listEl.childElementCount > events.length) this.listEl.lastElementChild?.remove();
  }

  private render(): void {
    if (!this.listEl) return;

    if (this.tab === "shared") return void this.renderShared(this.listEl);

    this.listEl.empty();
    const events = this.filtered();

    this.newest = events[0] ?? null;

    if (!events.length) this.listEl.createDiv({ text: "No events" });

    for (const activityEvent of events) eventRow(this.listEl, activityEvent);
  }

  private renderShared(element: HTMLElement): void {
    const token = ++this.token;

    element.empty();
    element.createDiv({ text: "Loading" });
    this.shared().then(
      (rows) => {
        if (token !== this.token || this.tab !== "shared") return;

        element.empty();
        const shown = rows.filter(
          (entry) =>
            !this.errorsOnly || entry.kind === "error" || entry.kind === "auth_fail" || entry.kind === "reauth_fail",
        );

        if (!shown.length) element.createDiv({ text: "No events" });

        for (const entry of shown) {
          const row = element.createDiv({ text: auditText(entry) });

          css(row, {
            fontFamily: MONOSPACE_FONT,
            fontSize: SMALLEST_FONT,
            padding: "2px 0",
            whiteSpace: "pre-wrap",
            wordBreak: "break-all",
          });

          if (entry.kind === "error" || entry.kind === "auth_fail" || entry.kind === "reauth_fail")
            row.style.color = ERROR_COLOR;
        }
      },
      (error) => {
        if (token === this.token) element.setText("Cannot load the audit log: " + (error as Error).message);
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
    const element = this.contentEl;

    element.createEl("p", { text: i.path });
    const table = element.createEl("table");
    const row = (label: string, value: string) => {
      const trace = table.createEl("tr");

      trace.createEl("td", { text: label });
      trace.createEl("td", { text: value });
    };

    row("Type", i.type);
    row("State", i.state);
    row("Server sequence reached", i.cursor === null ? "none" : String(i.cursor));
    row("Last snapshot", i.snapshot === null ? "none" : String(i.snapshot));
    element.createEl("h4", { text: "Server versions" });

    if (i.versionsError) element.createDiv({ text: `Cannot list versions: ${i.versionsError}` });
    else if (!i.versions.length) element.createDiv({ text: "No versions" });

    for (const versionInfo of [...i.versions].reverse())
      element.createDiv({
        text: `${stamp(versionInfo.created * 1000)}  ${versionInfo.size} bytes  seq ${versionInfo.upto}`,
      });

    element.createEl("h4", { text: "Recent activity" });

    if (!i.events.length) element.createDiv({ text: "No events" });

    for (const activityEvent of i.events) eventRow(element, activityEvent);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** The engine members that {@link RestoreModal} uses. */
interface RestoreEngine {
  versionText(path: string, upto: number): Promise<string>;
  currentText(path: string): Promise<string>;
  restoreVersion(path: string, upto: number): Promise<void>;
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
    private engine: RestoreEngine,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Restore file to an earlier version");
    css(this.modalEl, { width: WIDE_MODAL });
    const body = this.contentEl.createDiv();

    css(body, { display: "flex", gap: "12px", height: "60vh" });
    this.listEl = body.createDiv();
    css(this.listEl, {
      width: "260px",
      flexShrink: "0",
      overflowY: "auto",
      borderRight: "1px solid var(--background-modifier-border)",
      paddingRight: "8px",
    });
    const element = body.createDiv();

    css(element, { flex: "1", display: "flex", flexDirection: "column", minWidth: "0" });
    this.diffEl = element.createDiv();
    css(this.diffEl, { flex: "1", overflow: "auto" });
    this.button = element.createEl("button", { text: "Restore this version" });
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
      const element = this.listEl.createDiv({ text: `${stamp(value.created * 1000)} (${value.size} bytes)` });

      css(element, { padding: "4px 6px", cursor: "pointer", borderRadius: "var(--radius-s)" });

      if (value.upto === this.selected) element.style.background = "var(--background-modifier-hover)";

      element.addEventListener("click", () => void this.select(value.upto));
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
    } catch (error) {
      if (token !== this.token) return;

      this.diffEl?.empty();
      const element = this.diffEl?.createDiv({ text: (error as Error).message });

      if (element) element.style.color = ERROR_COLOR;
    }
  }

  private showDiff(current: string, old: string): void {
    const element = this.diffEl;

    if (!element) return;

    element.empty();
    const lines = diffLines(current, old);

    if (current === old) {
      element.createDiv({ text: "This version is the same as the current file" });

      if (this.button) this.button.disabled = true;

      return;
    }

    if (this.button) this.button.disabled = false;

    for (const line of lines) {
      const mark = line.op === "add" ? "+ " : line.op === "remove" ? "- " : "  ";
      const row = element.createDiv({ text: mark + line.text });

      css(row, { fontFamily: MONOSPACE_FONT, fontSize: SMALLEST_FONT, whiteSpace: "pre-wrap", wordBreak: "break-all" });

      if (line.op === "add") row.style.background = "var(--background-modifier-success)";

      if (line.op === "remove") row.style.background = "var(--background-modifier-error)";
    }
  }

  private async restore(): Promise<void> {
    if (this.selected === null) return;

    try {
      await this.engine.restoreVersion(this.path, this.selected);
      new Notice("Restored " + this.path);
      this.close();
    } catch (error) {
      new Notice(RESTORE_FAILED + (error as Error).message);
    }
  }
}

/** The engine members that {@link DeletedModal} uses. */
interface DeletedEngine {
  restoreDeleted(file: string): Promise<string>;
  auditLog(): Promise<AuditEntry[]>;
}

export class DeletedModal extends Modal {
  private deletions = new Map<string, AuditEntry>();
  private rows = new Map<string, { row: HTMLElement; detail: HTMLElement }>();
  private query = "";
  private listEl: HTMLElement | null = null;

  constructor(
    app: App,
    private files: { file: string; path: string }[],
    private engine: DeletedEngine,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Restore a deleted file");
    const search = this.contentEl.createEl("input", { type: "search" });

    search.placeholder = "Search deleted files...";
    css(search, { width: "100%", marginBottom: "8px" });
    search.addEventListener("input", () => {
      this.query = search.value.toLowerCase();
      this.render();
    });
    this.listEl = this.contentEl.createDiv();
    css(this.listEl, { maxHeight: "60vh", overflowY: "auto" });

    for (const file of this.files) this.rows.set(file.file, this.buildRow(this.listEl, file));

    this.render();
    search.focus();
    void this.engine.auditLog().then(
      (entries) => {
        this.deletions = localDeletions(entries);

        this.render();
      },
      () => {},
    );
  }

  onClose(): void {
    this.listEl = null;
    this.rows.clear();
    this.contentEl.empty();
  }

  private buildRow(
    parent: HTMLElement,
    file: { file: string; path: string },
  ): { row: HTMLElement; detail: HTMLElement } {
    const row = parent.createDiv();

    css(row, { display: "flex", gap: "8px", alignItems: "center", padding: "4px 0" });
    const label = row.createDiv();

    css(label, { flex: "1", minWidth: "0", wordBreak: "break-all" });
    label.createDiv({ text: file.path.slice(file.path.lastIndexOf("/") + 1).replace(/\.md$/, "") });
    const detail = label.createDiv();

    css(detail, { color: "var(--text-muted)", fontSize: SMALLEST_FONT });
    const btn = row.createEl("button", { text: "Restore" });

    btn.addEventListener("click", () => {
      btn.disabled = true;
      void this.engine.restoreDeleted(file.file).then(
        (path) => {
          new Notice("Restored " + path);
          this.close();
        },
        (error) => {
          btn.disabled = false;
          new Notice(RESTORE_FAILED + (error as Error).message);
        },
      );
    });

    return { row, detail };
  }

  private render(): void {
    const list = this.listEl;

    if (!list) return;

    list.empty();
    const time = (file: { file: string }) => this.deletions.get(file.file)?.time ?? 0;
    const shown = this.files
      .filter((file) => file.path.toLowerCase().includes(this.query))
      .sort((left, right) => time(right) - time(left) || left.path.localeCompare(right.path));

    if (!shown.length) list.createDiv({ text: "No matches" });

    const today = new Date().setHours(0, 0, 0, 0);
    let group = "";

    for (const file of shown) {
      const deletion = this.deletions.get(file.file);
      const isToday = time(file) >= today;
      const heading = isToday ? "Today" : "Earlier";

      if (heading !== group) {
        group = heading;
        css(list.createDiv({ text: heading }), { fontWeight: "var(--font-semibold)", marginTop: "8px" });
      }

      const { row, detail } = this.rows.get(file.file)!;
      const parts = [file.path.slice(0, Math.max(file.path.lastIndexOf("/"), 0))];

      if (deletion) {
        const date = new Date(deletion.time);

        parts.push(
          deletion.deviceName,
          isToday
            ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
            : date.toLocaleDateString([], { day: "numeric", month: "short" }),
        );
      }

      detail.setText(parts.filter(Boolean).join(" · "));
      list.appendChild(row);
    }
  }
}

/** The engine members that {@link BlobVersionsModal} uses. */
interface BlobVersionsEngine {
  readonly blobs: Pick<BlobSync, "restoreBlobVersion">;
  restoreVersion(path: string, upto: number): Promise<void>;
}

export class BlobVersionsModal extends Modal {
  constructor(
    app: App,
    private path: string,
    private versions: { rev: number; created: number; device: string | null; size: number }[],
    private snapshots: { upto: number; created: number; size: number }[],
    private engine: BlobVersionsEngine,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Restore " + this.path);
    const element = this.contentEl.createDiv();

    css(element, { maxHeight: "60vh", overflowY: "auto" });

    const rows = [
      ...this.versions.map((version) => ({
        created: version.created,
        text: `${version.device ?? "unknown device"} (${version.size} bytes)`,
        restore: () => this.engine.blobs.restoreBlobVersion(this.path, version.rev),
      })),
      ...this.snapshots.map((snapshot) => ({
        created: snapshot.created,
        text: `text snapshot (${snapshot.size} bytes)`,
        restore: () => this.engine.restoreVersion(this.path, snapshot.upto),
      })),
    ];

    for (const row of rows.sort((left, right) => right.created - left.created)) this.addRow(element, row);
  }

  private addRow(element: HTMLElement, version: { created: number; text: string; restore: () => Promise<void> }): void {
    const row = element.createDiv();

    css(row, { display: "flex", gap: "8px", alignItems: "center", padding: "4px 0" });
    const label = row.createDiv({ text: `${stamp(version.created * 1000)}, ${version.text}` });

    css(label, { flex: "1" });
    const btn = row.createEl("button", { text: "Restore" });

    btn.addEventListener("click", () => {
      btn.disabled = true;
      void version.restore().then(
        () => {
          new Notice("Restored " + this.path);
          this.close();
        },
        (error) => {
          btn.disabled = false;
          new Notice(RESTORE_FAILED + (error as Error).message);
        },
      );
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** The engine members that {@link ConflictModal} uses. */
interface ConflictEngine {
  readonly conflicts: Pick<Conflicts, "pendingConflicts" | "conflictInfo" | "conflictTexts" | "resolveConflict">;
  pendingFailures(): Failure[];
  retryFailure(id: string): Promise<void>;
  proposedName(path: string): string;
  renameFailure(id: string, to: string): Promise<void>;
}

export class ConflictModal extends Modal {
  private index = 0;
  private token = 0;

  constructor(
    app: App,
    private engine: ConflictEngine,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Sync conflicts");
    css(this.modalEl, { width: WIDE_MODAL });
    void this.render();
  }

  onClose(): void {
    this.token++;
    this.contentEl.empty();
  }

  private async render(): Promise<void> {
    const token = ++this.token;
    const element = this.contentEl;

    element.empty();
    const list = this.engine.conflicts.pendingConflicts();
    const failures = this.engine.pendingFailures();

    this.renderFailures(element, failures);

    if (!list.length) {
      if (!failures.length) element.createDiv({ text: "No pending conflicts" });

      return;
    }

    if (this.index >= list.length) this.index = 0;

    const chunk = list[this.index];

    element.createDiv({ text: `${this.index + 1} of ${list.length}: ${chunk.origPath}` });
    element.createDiv({ text: `Mine is ${chunk.path}. Theirs is ${chunk.origPath}.` });
    const diffEl = element.createDiv();

    css(diffEl, { maxHeight: "50vh", overflow: "auto", margin: "8px 0" });
    const row = element.createDiv({ cls: BUTTON_ROW_CLASS });
    const choices: [string, ConflictChoice][] = [
      ["Keep mine", "mine"],
      ["Keep theirs", "theirs"],
      ["Keep both", "both"],
    ];

    for (const [label, choice] of choices) {
      row.createEl("button", { text: label }).addEventListener("click", () => void this.resolve(chunk, choice));
    }

    await this.renderDiff(diffEl, chunk, token);
  }

  private renderFailures(element: HTMLElement, failures: Failure[]): void {
    for (const failure of failures) {
      const box = element.createDiv();

      css(box, { marginBottom: "12px" });
      box.createDiv({ text: `Failed: ${failure.path}` });
      css(box.createDiv({ text: failure.message }), { color: ERROR_COLOR, fontSize: SMALLEST_FONT });
      const row = box.createDiv({ cls: BUTTON_ROW_CLASS });

      if (cleanPath(failure.path) !== failure.path) {
        const input = row.createEl("input", { type: "text" });

        input.value = this.engine.proposedName(failure.path);
        css(input, { flex: "1" });
        row
          .createEl("button", { text: "Rename" })
          .addEventListener(
            "click",
            () => void this.act("Rename failed: ", () => this.engine.renameFailure(failure.file, input.value)),
          );
      }

      row
        .createEl("button", { text: "Try again" })
        .addEventListener(
          "click",
          () => void this.act("Try again failed: ", () => this.engine.retryFailure(failure.file)),
        );
    }
  }

  private async act(errorPrefix: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      new Notice(errorPrefix + (error as Error).message);
    }

    await this.render();
  }

  private async renderDiff(
    diffEl: HTMLElement,
    chunk: ReturnType<Conflicts["pendingConflicts"]>[number],
    token: number,
  ): Promise<void> {
    try {
      if (chunk.kind === "blob") {
        const i = await this.engine.conflicts.conflictInfo(chunk.file);

        if (token !== this.token) return;

        diffEl.createDiv({
          text: `Mine: ${i.mine.device}, ${new Date(i.mine.mtime).toLocaleString()}, ${i.mine.size} bytes`,
        });
        diffEl.createDiv({ text: `Theirs: ${i.theirs.device ?? "another device"}, ${i.theirs.size} bytes` });

        return;
      }

      const texts = await this.engine.conflicts.conflictTexts(chunk.file);

      if (token !== this.token) return;

      this.showDiff(diffEl, texts.theirs, texts.mine);
    } catch (error) {
      if (token !== this.token) return;

      diffEl.setText((error as Error).message);
    }
  }

  private showDiff(element: HTMLElement, theirs: string, mine: string): void {
    for (const line of diffLines(theirs, mine)) {
      const mark = line.op === "add" ? "+ " : line.op === "remove" ? "- " : "  ";
      const row = element.createDiv({ text: mark + line.text });

      css(row, { fontFamily: MONOSPACE_FONT, fontSize: SMALLEST_FONT, whiteSpace: "pre-wrap", wordBreak: "break-all" });

      if (line.op === "add") row.style.background = "var(--background-modifier-success)";

      if (line.op === "remove") row.style.background = "var(--background-modifier-error)";
    }
  }

  private async resolve(conflict: PendingConflict, choice: ConflictChoice): Promise<void> {
    await this.act("Resolve failed: ", () => this.engine.conflicts.resolveConflict(conflict.file, choice));
  }
}

/** The engine members that {@link OldCopyModal} uses. */
interface OldCopyEngine {
  pendingOldCopies(): { path: string; file: string }[];
  resolveOldCopy(path: string, choice: "remove" | "keep"): Promise<void>;
}

export class OldCopyModal extends Modal {
  constructor(
    app: App,
    private engine: OldCopyEngine,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Possible old copies");
    this.render();
  }

  private render(): void {
    const element = this.contentEl;

    element.empty();
    const list = this.engine.pendingOldCopies();

    if (!list.length) {
      element.createDiv({ text: "No pending files" });

      return;
    }

    element.createEl("p", {
      text: "These files have the same content as files deleted on the server. They are not synced until you choose.",
    });

    for (const item of list) {
      const row = element.createDiv({ cls: BUTTON_ROW_CLASS });

      row.createSpan({ text: item.path });
      const choices: [string, "remove" | "keep"][] = [
        ["Remove local copy", "remove"],
        ["Keep and sync as new file", "keep"],
      ];

      for (const [label, choice] of choices) {
        row.createEl("button", { text: label }).addEventListener("click", () => void this.resolve(item.path, choice));
      }
    }
  }

  private async resolve(path: string, choice: "remove" | "keep"): Promise<void> {
    try {
      await this.engine.resolveOldCopy(path, choice);
    } catch (error) {
      new Notice("Resolve failed: " + (error as Error).message);
    }

    this.render();
  }
}

/** An in-app yes/no question. The native `confirm()` takes the focus away from the Obsidian window. */
export function ask(app: App, question: string, action: string): Promise<boolean> {
  return new Promise((resolve) => {
    let answer = false;
    const modal = new Modal(app);

    modal.contentEl.createEl("p", { text: question });
    const row = modal.contentEl.createDiv({ cls: BUTTON_ROW_CLASS });

    row.createEl("button", { text: "Cancel" }).onclick = () => modal.close();
    const ok = row.createEl("button", { text: action, cls: "mod-warning" });

    ok.onclick = () => {
      answer = true;
      modal.close();
    };

    modal.onClose = () => resolve(answer);
    modal.open();
  });
}
