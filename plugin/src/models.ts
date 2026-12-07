import * as YDoc from "yjs";
import * as YAML from "yaml";
import { applyTextDiff, deepEqual } from "./util";

export enum Format {
  Markdown = "md",
  Canvas = "canvas",
  Json = "json",
  Yaml = "yaml",
  Text = "text",
}

export enum FileType {
  Note = "note",
  Canvas = "canvas",
  Data = "data",
  Blob = "blob",
  Config = "config",
}
type Obj = Record<string, any>;

export const LOCAL = "local";
export const REMOTE = "remote";
export const EDITOR = "editor";
export const RESTORE = "restore";
export const LOCAL_ORIGINS = new Set<unknown>([LOCAL, EDITOR, RESTORE]);

function isObj(candidate: unknown): candidate is Obj {
  return typeof candidate === "object" && candidate !== null && !Array.isArray(candidate);
}

export function jsonEqual(left: unknown, right: unknown): boolean {
  return deepEqual(left, right);
}

export function syncObjectIntoMap(map: YDoc.Map<any>, obj: Obj): void {
  for (const fieldKey of [...map.keys()]) if (!(fieldKey in obj)) map.delete(fieldKey);

  for (const [fieldKey, fieldValue] of Object.entries(obj)) {
    const cur = map.get(fieldKey);

    if (isObj(fieldValue)) {
      if (cur instanceof YDoc.Map) syncObjectIntoMap(cur, fieldValue);
      else {
        const yMap = new YDoc.Map<any>();

        map.set(fieldKey, yMap);
        syncObjectIntoMap(yMap, fieldValue);
      }
    } else if (cur instanceof YDoc.Map || !jsonEqual(cur, fieldValue)) {
      map.set(fieldKey, fieldValue);
    }
  }
}

export function mapToObject(map: YDoc.Map<any>): Obj {
  const out: Obj = {};

  for (const [fieldKey, fieldValue] of map.entries()) out[fieldKey] = fieldValue instanceof YDoc.Map ? mapToObject(fieldValue) : fieldValue;

  return out;
}

function addKeys(out: Obj, value: Obj, keys: string[], hint: Obj): void {
  for (const fieldKey of keys) if (fieldKey in value && !(fieldKey in out)) out[fieldKey] = orderLike(value[fieldKey], hint[fieldKey]);
}

export function orderLike(value: any, hint: any, topOrder: string[] = []): any {
  if (!isObj(value)) return value;

  const obj = isObj(hint) ? hint : {};
  const out: Obj = {};

  addKeys(out, value, Object.keys(obj), obj);
  addKeys(out, value, topOrder, {});
  addKeys(out, value, Object.keys(value).sort(), {});

  return out;
}

function syncOrder(yArray: YDoc.Array<string>, keys: string[]): void {
  const have = new Set<string>();

  for (let i = yArray.length - 1; i >= 0; i--) {
    const entryKey = yArray.get(i);

    if (!keys.includes(entryKey) || have.has(entryKey)) yArray.delete(i, 1);
    else have.add(entryKey);
  }

  const fresh = keys.filter((fieldKey) => !have.has(fieldKey));

  if (fresh.length) yArray.push(fresh);
}

function setStringSet(map: YDoc.Map<any>, ids: string[]): void {
  for (const fieldKey of [...map.keys()]) if (fieldKey !== "$set") map.delete(fieldKey);

  let set = map.get("$set");

  if (!(set instanceof YDoc.Map)) {
    set = new YDoc.Map<any>();
    map.set("$set", set);
  }

  const want = new Set<string>(ids);

  for (const fieldKey of [...set.keys()]) if (!want.has(fieldKey)) set.delete(fieldKey);

  for (const fieldKey of want) if (!set.has(fieldKey)) set.set(fieldKey, true);
}

function setScalar(map: YDoc.Map<any>, fieldValue: any): void {
  for (const fieldKey of [...map.keys()]) if (fieldKey !== "$root") map.delete(fieldKey);

  if (!deepEqual(map.get("$root"), fieldValue)) map.set("$root", fieldValue);
}

function setRoot(map: YDoc.Map<any>, fieldValue: any): void {
  if (isObj(fieldValue)) {
    map.delete("$set");
    map.delete("$root");
    syncObjectIntoMap(map, fieldValue);
  } else if (Array.isArray(fieldValue) && fieldValue.every((item) => typeof item === "string")) setStringSet(map, fieldValue);
  else setScalar(map, fieldValue);
}

function getRoot(map: YDoc.Map<any>, hint: any, topOrder?: string[]): any {
  if (map.has("$set")) {
    const keys = [...(map.get("$set") as YDoc.Map<any>).keys()];
    const handle: string[] = Array.isArray(hint) ? hint : [];

    return [...handle.filter((fieldKey) => keys.includes(fieldKey)), ...keys.filter((fieldKey) => !handle.includes(fieldKey)).sort()];
  }

  if (map.has("$root")) return map.get("$root");

  return orderLike(mapToObject(map), hint, topOrder);
}

export function indentOf(hint: string | null): string | number {
  if (!hint) return 2;

  const match = /^[\[{]\r?\n([ \t]+)\S/.exec(hint);

  return match ? match[1] : hint.includes("\n") ? 2 : 0;
}

function updateDocument(dir: YAML.Document, obj: Obj): void {
  const cur = (dir.toJS() ?? {}) as Obj;

  for (const fieldKey of Object.keys(cur)) if (!(fieldKey in obj)) dir.delete(fieldKey);

  for (const [fieldKey, fieldValue] of Object.entries(obj)) if (!(fieldKey in cur) || !deepEqual(cur[fieldKey], fieldValue)) dir.set(fieldKey, fieldValue);
}

function patchYaml(innerHint: string | null, obj: Obj): string {
  if (!innerHint) return Object.keys(obj).length ? YAML.stringify(obj) : "";

  const dir = YAML.parseDocument(innerHint);

  if (dir.errors.length || !YAML.isMap(dir.contents)) return YAML.stringify(obj);

  updateDocument(dir, obj);

  const out = String(dir);

  return out.endsWith("\n") || out === "" ? out : out + "\n";
}

// ---------- notes ----------

export interface NoteSplit {
  fm: Obj | null;
  fmLen: number;
  inner: string;
  body: string;
}

const FM_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

export function splitNote(noteText: string): NoteSplit {
  const match = FM_RE.exec(noteText);

  if (!match) return { "fm": null, fmLen: 0, inner: "", body: noteText };

  const inner = match[1] ?? "";

  try {
    const parsed = inner.trim() === "" ? {} : YAML.parse(inner);

    if (parsed === null || parsed === undefined) return { "fm": {}, fmLen: match[0].length, inner, body: noteText.slice(match[0].length) };

    if (!isObj(parsed)) return { "fm": null, fmLen: 0, inner: "", body: noteText };

    return { "fm": parsed, fmLen: match[0].length, inner, body: noteText.slice(match[0].length) };
  } catch {
    return { "fm": null, fmLen: 0, inner: "", body: noteText };
  }
}

export function noteFmBlock(doc: YDoc.Doc, currentBlock: string): string {
  const obj = mapToObject(doc.getMap("fm"));
  const hint = currentBlock ? splitNote(currentBlock) : null;

  if (hint && hint.fm && deepEqual(hint.fm, obj)) return currentBlock;

  if (Object.keys(obj).length === 0) return "";

  const ordered = orderLike(obj, hint?.fm ?? undefined, doc.getArray<string>("fmOrder").toArray());

  return `---\n${patchYaml(hint?.fm ? hint.inner : null, ordered)}---\n`;
}

function applyNote(doc: YDoc.Doc, noteText: string, origin: string): boolean {
  const noteSplit = splitNote(noteText);

  doc.transact(() => {
    const frontMatter = doc.getMap<any>("fm");

    syncObjectIntoMap(frontMatter, noteSplit.fm ?? {});
    syncOrder(doc.getArray<string>("fmOrder"), Object.keys(noteSplit.fm ?? {}));
    applyTextDiff(doc.getText("body"), noteSplit.body);
  }, origin);

  return true;
}

function renderNote(doc: YDoc.Doc, hint: string | null): string {
  const cur = hint ? hint.slice(0, splitNote(hint).fmLen) : "";

  return noteFmBlock(doc, cur) + doc.getText("body").toString();
}

// ---------- canvas ----------

function applyCanvas(doc: YDoc.Doc, raw: string, origin: string): boolean {
  let obj: Obj;

  try {
    obj = JSON.parse(raw);
  } catch {
    return false;
  }

  if (!isObj(obj)) return false;

  const { nodes = [], edges = [], ...rest } = obj;

  doc.transact(() => {
    for (const [name, list] of [["nodes", nodes], ["edges", edges]] as const) {
      const map = doc.getMap<YDoc.Map<any>>(name);
      const ids = new Set<string>();

      for (const item of Array.isArray(list) ? list : []) {
        if (!isObj(item) || typeof item.id !== "string") continue;

        ids.add(item.id);
        let yMap = map.get(item.id);

        if (!(yMap instanceof YDoc.Map)) {
          yMap = new YDoc.Map<any>();
          map.set(item.id, yMap);
        }

        syncObjectIntoMap(yMap, item);
      }

      for (const fieldKey of [...map.keys()]) if (!ids.has(fieldKey)) map.delete(fieldKey);
    }

    syncObjectIntoMap(doc.getMap<any>("meta"), rest);
  }, origin);

  return true;
}

function renderCanvas(doc: YDoc.Doc, hint: string | null): string {
  let obj: Obj = {};

  try {
    obj = hint ? JSON.parse(hint) : {};
  } catch {}

  const list = (name: "nodes" | "edges") => {
    const map = doc.getMap<YDoc.Map<any>>(name);
    const hintArr: Obj[] = Array.isArray(obj[name]) ? obj[name] : [];
    const hintIds = hintArr.map((item) => item?.id);
    const ids = [...map.keys()];
    const ordered = [...hintIds.filter((i) => ids.includes(i)), ...ids.filter((i) => !hintIds.includes(i)).sort()];

    return ordered.map((id) => {
      const hintItem = hintArr.find((item) => item?.id === id);

      return orderLike(mapToObject(map.get(id)!), hintItem);
    });
  };
  const meta = orderLike(mapToObject(doc.getMap<any>("meta")), obj);
  const line = (items: Obj[]) => (items.length ? "\n" + items.map((num) => "\t\t" + JSON.stringify(num)).join(",\n") + "\n\t" : "");
  const parts = [`\t"nodes":[${line(list("nodes"))}]`, `\t"edges":[${line(list("edges"))}]`];

  for (const [fieldKey, fieldValue] of Object.entries(meta)) parts.push(`\t${JSON.stringify(fieldKey)}:${JSON.stringify(fieldValue)}`);

  return `{\n${parts.join(",\n")}\n}`;
}

// ---------- json / yaml ----------

function applyData(doc: YDoc.Doc, format: Format.Json | Format.Yaml, raw: string, origin: string): boolean {
  let parsedValue: any;

  try {
    parsedValue = format === Format.Json ? (raw.trim() === "" ? {} : JSON.parse(raw)) : YAML.parse(raw) ?? {};
  } catch {
    return false;
  }

  doc.transact(() => {
    setRoot(doc.getMap<any>("root"), parsedValue);
    syncOrder(doc.getArray<string>("rootOrder"), isObj(parsedValue) ? Object.keys(parsedValue) : []);
  }, origin);

  return true;
}

function parseHint(format: Format.Json | Format.Yaml, hint: string | null): any {
  if (!hint) return undefined;

  try {
    return format === Format.Json ? JSON.parse(hint) : YAML.parse(hint);
  } catch {
    return undefined;
  }
}

function renderData(doc: YDoc.Doc, format: Format.Json | Format.Yaml, hint: string | null): string {
  const hintValue = parseHint(format, hint);
  const root = getRoot(doc.getMap<any>("root"), hintValue, doc.getArray<string>("rootOrder").toArray());

  if (format === Format.Json) {
    const out = JSON.stringify(root, null, indentOf(hint));

    return hint?.endsWith("\n") ? out + "\n" : out;
  }

  if (isObj(root) && isObj(hintValue)) return patchYaml(hint, root);

  return YAML.stringify(root);
}

// ---------- dispatch ----------

export function applyFile(doc: YDoc.Doc, format: Format, raw: string, origin: string = LOCAL): boolean {
  switch (format) {
    case Format.Markdown:
      return applyNote(doc, raw, origin);
    case Format.Canvas:
      return applyCanvas(doc, raw, origin);
    case Format.Json:
    case Format.Yaml:
      return applyData(doc, format, raw, origin);
    default:
      doc.transact(() => applyTextDiff(doc.getText("body"), raw), origin);

      return true;
  }
}

export function renderFile(doc: YDoc.Doc, format: Format, hint: string | null): string {
  switch (format) {
    case Format.Markdown:
      return renderNote(doc, hint);
    case Format.Canvas:
      return renderCanvas(doc, hint);
    case Format.Json:
    case Format.Yaml:
      return renderData(doc, format, hint);
    default:
      return doc.getText("body").toString();
  }
}

function mergeValues(remote: unknown, local: unknown): unknown {
  if (!isObj(remote) || !isObj(local)) return local;

  const out: Obj = { ...remote };

  for (const [fieldKey, value] of Object.entries(local)) out[fieldKey] = fieldKey in out ? mergeValues(out[fieldKey], value) : value;

  return out;
}

/**
 * Merges the objects of two files that never shared history. Keys from both stay.
 * For a key in both, `local` wins. null when the format has no keys or a text does not parse.
 */
export function mergeData(format: Format, remote: string, local: string): string | null {
  if (format !== Format.Json && format !== Format.Yaml) return null;

  try {
    const parse = (rawText: string): unknown => (format === Format.Json ? (rawText.trim() ? JSON.parse(rawText) : {}) : (YAML.parse(rawText) ?? {}));
    const remoteValue = parse(remote);
    const line = parse(local);

    if (!isObj(remoteValue) || !isObj(line)) return null;

    const mergedValue = mergeValues(remoteValue, line);

    if (format === Format.Yaml) return YAML.stringify(mergedValue);

    const out = JSON.stringify(mergedValue, null, indentOf(local));

    return local.endsWith("\n") ? out + "\n" : out;
  } catch {
    return null;
  }
}

/** Keys that stay on the device: never read into the shared document, never written to disk from it. */
export function deviceLocalKeys(path: string): readonly string[] {
  return path === ".obsidian/app.json" ? ["mobileToolbarCommands"] : [];
}

function jsonObject(raw: string | null): Obj | null {
  if (raw === null) return null;

  try {
    const parsedValue = JSON.parse(raw);

    return isObj(parsedValue) ? parsedValue : null;
  } catch {
    return null;
  }
}

function stringifyLike(obj: Obj, hint: string): string {
  const out = JSON.stringify(obj, null, indentOf(hint));

  return hint.endsWith("\n") ? out + "\n" : out;
}

/** `applyFile` for the file at `path`, without the device-local keys. */
export function applyFileAt(doc: YDoc.Doc, path: string, format: Format, raw: string, origin: string = LOCAL): boolean {
  const keys = deviceLocalKeys(path);
  const obj = keys.length ? jsonObject(raw) : null;

  if (obj && keys.some((fieldKey) => fieldKey in obj)) {
    for (const fieldKey of keys) delete obj[fieldKey];

    return applyFile(doc, format, stringifyLike(obj, raw), origin);
  }

  return applyFile(doc, format, raw, origin);
}

/** `renderFile` for the file at `path`, with the device-local keys of `hint`. */
export function renderFileAt(doc: YDoc.Doc, path: string, format: Format, hint: string | null): string {
  const rendered = renderFile(doc, format, hint);
  const keys = deviceLocalKeys(path);
  const obj = keys.length ? jsonObject(rendered) : null;

  if (!obj) return rendered;

  const mine = jsonObject(hint) ?? {};
  let changed = false;

  for (const fieldKey of keys) {
    if (fieldKey in mine) {
      if (!deepEqual(mine[fieldKey], obj[fieldKey])) {
        obj[fieldKey] = mine[fieldKey];
        changed = true;
      }
    } else if (fieldKey in obj) {
      delete obj[fieldKey];
      changed = true;
    }
  }

  return changed ? stringifyLike(obj, hint ?? rendered) : rendered;
}

function notesEqual(leftText: string, rightText: string): boolean {
  const noteSplit = splitNote(leftText);
  const right = splitNote(rightText);

  return noteSplit.body === right.body && deepEqual(noteSplit.fm ?? {}, right.fm ?? {});
}

export function contentEqual(format: Format, leftText: string, rightText: string): boolean {
  if (leftText === rightText) return true;

  try {
    switch (format) {
      case Format.Markdown:
        return notesEqual(leftText, rightText);
      case Format.Canvas:
      case Format.Json:
        return deepEqual(JSON.parse(leftText), JSON.parse(rightText));
      case Format.Yaml:
        return deepEqual(YAML.parse(leftText) ?? {}, YAML.parse(rightText) ?? {});
      default:
        return false;
    }
  } catch {
    return false;
  }
}
