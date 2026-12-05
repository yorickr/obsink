import * as YDoc from "yjs";
import * as YAML from "yaml";
import { applyTextDiff, deepEqual } from "./util";

export type Format = "md" | "canvas" | "json" | "yaml" | "text";
export type FileType = "note" | "canvas" | "data" | "blob" | "config";
type Obj = Record<string, any>;

export const LOCAL = "local";
export const REMOTE = "remote";
export const EDITOR = "editor";
export const RESTORE = "restore";
export const LOCAL_ORIGINS = new Set<unknown>([LOCAL, EDITOR, RESTORE]);

function isObj(val: unknown): val is Obj {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function jsonEqual(left: unknown, right: unknown): boolean {
  return deepEqual(left, right);
}

export function syncObjectIntoMap(map: YDoc.Map<any>, obj: Obj): void {
  for (const key of [...map.keys()]) if (!(key in obj)) map.delete(key);

  for (const [key, val] of Object.entries(obj)) {
    const cur = map.get(key);

    if (isObj(val)) {
      if (cur instanceof YDoc.Map) syncObjectIntoMap(cur, val);
      else {
        const msg3 = new YDoc.Map<any>();

        map.set(key, msg3);
        syncObjectIntoMap(msg3, val);
      }
    } else if (cur instanceof YDoc.Map || !jsonEqual(cur, val)) {
      map.set(key, val);
    }
  }
}

export function mapToObject(map: YDoc.Map<any>): Obj {
  const out: Obj = {};

  for (const [key, val] of map.entries()) out[key] = val instanceof YDoc.Map ? mapToObject(val) : val;

  return out;
}

function addKeys(out: Obj, value: Obj, keys: string[], hint: Obj): void {
  for (const key of keys) if (key in value && !(key in out)) out[key] = orderLike(value[key], hint[key]);
}

export function orderLike(value: any, hint: any, topOrder: string[] = []): any {
  if (!isObj(value)) return value;

  const hash2 = isObj(hint) ? hint : {};
  const out: Obj = {};

  addKeys(out, value, Object.keys(hash2), hash2);
  addKeys(out, value, topOrder, {});
  addKeys(out, value, Object.keys(value).sort(), {});

  return out;
}

function syncOrder(arr: YDoc.Array<string>, keys: string[]): void {
  const have = new Set<string>();

  for (let i = arr.length - 1; i >= 0; i--) {
    const key = arr.get(i);

    if (!keys.includes(key) || have.has(key)) arr.delete(i, 1);
    else have.add(key);
  }

  const fresh = keys.filter((key) => !have.has(key));

  if (fresh.length) arr.push(fresh);
}

function setStringSet(map: YDoc.Map<any>, val: string[]): void {
  for (const key of [...map.keys()]) if (key !== "$set") map.delete(key);

  let set = map.get("$set");

  if (!(set instanceof YDoc.Map)) {
    set = new YDoc.Map<any>();
    map.set("$set", set);
  }

  const want = new Set<string>(val);

  for (const key of [...set.keys()]) if (!want.has(key)) set.delete(key);

  for (const key of want) if (!set.has(key)) set.set(key, true);
}

function setScalar(map: YDoc.Map<any>, val: any): void {
  for (const key of [...map.keys()]) if (key !== "$root") map.delete(key);

  if (!deepEqual(map.get("$root"), val)) map.set("$root", val);
}

function setRoot(map: YDoc.Map<any>, val: any): void {
  if (isObj(val)) {
    map.delete("$set");
    map.delete("$root");
    syncObjectIntoMap(map, val);
  } else if (Array.isArray(val) && val.every((item4) => typeof item4 === "string")) setStringSet(map, val);
  else setScalar(map, val);
}

function getRoot(map: YDoc.Map<any>, hint: any, topOrder?: string[]): any {
  if (map.has("$set")) {
    const keys = [...(map.get("$set") as YDoc.Map<any>).keys()];
    const handle: string[] = Array.isArray(hint) ? hint : [];

    return [...handle.filter((key) => keys.includes(key)), ...keys.filter((key) => !handle.includes(key)).sort()];
  }

  if (map.has("$root")) return map.get("$root");

  return orderLike(mapToObject(map), hint, topOrder);
}

export function indentOf(hint: string | null): string | number {
  if (!hint) return 2;

  const msg2 = /^[\[{]\r?\n([ \t]+)\S/.exec(hint);

  return msg2 ? msg2[1] : hint.includes("\n") ? 2 : 0;
}

function updateDocument(dir: YAML.Document, obj: Obj): void {
  const cur = (dir.toJS() ?? {}) as Obj;

  for (const key of Object.keys(cur)) if (!(key in obj)) dir.delete(key);

  for (const [key, val] of Object.entries(obj)) if (!(key in cur) || !deepEqual(cur[key], val)) dir.set(key, val);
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

export function splitNote(text: string): NoteSplit {
  const match = FM_RE.exec(text);

  if (!match) return { "fm": null, fmLen: 0, inner: "", body: text };

  const inner = match[1] ?? "";

  try {
    const parsed = inner.trim() === "" ? {} : YAML.parse(inner);

    if (parsed === null || parsed === undefined) return { "fm": {}, fmLen: match[0].length, inner, body: text.slice(match[0].length) };

    if (!isObj(parsed)) return { "fm": null, fmLen: 0, inner: "", body: text };

    return { "fm": parsed, fmLen: match[0].length, inner, body: text.slice(match[0].length) };
  } catch {
    return { "fm": null, fmLen: 0, inner: "", body: text };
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

function applyNote(doc: YDoc.Doc, text: string, origin: string): boolean {
  const str = splitNote(text);

  doc.transact(() => {
    const frontMatter = doc.getMap<any>("fm");

    syncObjectIntoMap(frontMatter, str.fm ?? {});
    syncOrder(doc.getArray<string>("fmOrder"), Object.keys(str.fm ?? {}));
    applyTextDiff(doc.getText("body"), str.body);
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
        let msg = map.get(item.id);

        if (!(msg instanceof YDoc.Map)) {
          msg = new YDoc.Map<any>();
          map.set(item.id, msg);
        }

        syncObjectIntoMap(msg, item);
      }

      for (const key of [...map.keys()]) if (!ids.has(key)) map.delete(key);
    }

    syncObjectIntoMap(doc.getMap<any>("meta"), rest);
  }, origin);

  return true;
}

function renderCanvas(doc: YDoc.Doc, hint: string | null): string {
  let hash: Obj = {};

  try {
    hash = hint ? JSON.parse(hint) : {};
  } catch {}

  const list = (name: "nodes" | "edges") => {
    const map = doc.getMap<YDoc.Map<any>>(name);
    const hintArr: Obj[] = Array.isArray(hash[name]) ? hash[name] : [];
    const hintIds = hintArr.map((item3) => item3?.id);
    const ids = [...map.keys()];
    const ordered = [...hintIds.filter((i) => ids.includes(i)), ...ids.filter((i) => !hintIds.includes(i)).sort()];

    return ordered.map((id) => {
      const hashNew = hintArr.find((item2) => item2?.id === id);

      return orderLike(mapToObject(map.get(id)!), hashNew);
    });
  };
  const meta = orderLike(mapToObject(doc.getMap<any>("meta")), hash);
  const line = (items: Obj[]) => (items.length ? "\n" + items.map((num) => "\t\t" + JSON.stringify(num)).join(",\n") + "\n\t" : "");
  const parts = [`\t"nodes":[${line(list("nodes"))}]`, `\t"edges":[${line(list("edges"))}]`];

  for (const [key5, val] of Object.entries(meta)) parts.push(`\t${JSON.stringify(key5)}:${JSON.stringify(val)}`);

  return `{\n${parts.join(",\n")}\n}`;
}

// ---------- json / yaml ----------

function applyData(doc: YDoc.Doc, format: "json" | "yaml", raw: string, origin: string): boolean {
  let val5: any;

  try {
    val5 = format === "json" ? (raw.trim() === "" ? {} : JSON.parse(raw)) : YAML.parse(raw) ?? {};
  } catch {
    return false;
  }

  doc.transact(() => {
    setRoot(doc.getMap<any>("root"), val5);
    syncOrder(doc.getArray<string>("rootOrder"), isObj(val5) ? Object.keys(val5) : []);
  }, origin);

  return true;
}

function parseHint(format: "json" | "yaml", hint: string | null): any {
  if (!hint) return undefined;

  try {
    return format === "json" ? JSON.parse(hint) : YAML.parse(hint);
  } catch {
    return undefined;
  }
}

function renderData(doc: YDoc.Doc, format: "json" | "yaml", hint: string | null): string {
  const hashValue = parseHint(format, hint);
  const val4 = getRoot(doc.getMap<any>("root"), hashValue, doc.getArray<string>("rootOrder").toArray());

  if (format === "json") {
    const out = JSON.stringify(val4, null, indentOf(hint));

    return hint?.endsWith("\n") ? out + "\n" : out;
  }

  if (isObj(val4) && isObj(hashValue)) return patchYaml(hint, val4);

  return YAML.stringify(val4);
}

// ---------- dispatch ----------

export function applyFile(doc: YDoc.Doc, format: Format, raw: string, origin: string = LOCAL): boolean {
  switch (format) {
    case "md":
      return applyNote(doc, raw, origin);
    case "canvas":
      return applyCanvas(doc, raw, origin);
    case "json":
    case "yaml":
      return applyData(doc, format, raw, origin);
    default:
      doc.transact(() => applyTextDiff(doc.getText("body"), raw), origin);

      return true;
  }
}

export function renderFile(doc: YDoc.Doc, format: Format, hint: string | null): string {
  switch (format) {
    case "md":
      return renderNote(doc, hint);
    case "canvas":
      return renderCanvas(doc, hint);
    case "json":
    case "yaml":
      return renderData(doc, format, hint);
    default:
      return doc.getText("body").toString();
  }
}

function mergeValues(remote: unknown, local: unknown): unknown {
  if (!isObj(remote) || !isObj(local)) return local;

  const out: Obj = { ...remote };

  for (const [key4, val3] of Object.entries(local)) out[key4] = key4 in out ? mergeValues(out[key4], val3) : val3;

  return out;
}

/**
 * Merges the objects of two files that never shared history. Keys from both stay.
 * For a key in both, `local` wins. null when the format has no keys or a text does not parse.
 */
export function mergeData(format: Format, remote: string, local: string): string | null {
  if (format !== "json" && format !== "yaml") return null;

  try {
    const parse = (text2: string): unknown => (format === "json" ? (text2.trim() ? JSON.parse(text2) : {}) : (YAML.parse(text2) ?? {}));
    const res = parse(remote);
    const line2 = parse(local);

    if (!isObj(res) || !isObj(line2)) return null;

    const val2 = mergeValues(res, line2);

    if (format === "yaml") return YAML.stringify(val2);

    const out = JSON.stringify(val2, null, indentOf(local));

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
    const val = JSON.parse(raw);

    return isObj(val) ? val : null;
  } catch {
    return null;
  }
}

function stringifyLike(obj3: Obj, hint: string): string {
  const out = JSON.stringify(obj3, null, indentOf(hint));

  return hint.endsWith("\n") ? out + "\n" : out;
}

/** `applyFile` for the file at `path`, without the device-local keys. */
export function applyFileAt(doc: YDoc.Doc, path: string, format: Format, raw: string, origin: string = LOCAL): boolean {
  const keys = deviceLocalKeys(path);
  const obj2 = keys.length ? jsonObject(raw) : null;

  if (obj2 && keys.some((key3) => key3 in obj2)) {
    for (const key2 of keys) delete obj2[key2];

    return applyFile(doc, format, stringifyLike(obj2, raw), origin);
  }

  return applyFile(doc, format, raw, origin);
}

/** `renderFile` for the file at `path`, with the device-local keys of `hint`. */
export function renderFileAt(doc: YDoc.Doc, path: string, format: Format, hint: string | null): string {
  const rendered = renderFile(doc, format, hint);
  const keys = deviceLocalKeys(path);
  const other = keys.length ? jsonObject(rendered) : null;

  if (!other) return rendered;

  const mine = jsonObject(hint) ?? {};
  let changed = false;

  for (const key of keys) {
    if (key in mine) {
      if (!deepEqual(mine[key], other[key])) {
        other[key] = mine[key];
        changed = true;
      }
    } else if (key in other) {
      delete other[key];
      changed = true;
    }
  }

  return changed ? stringifyLike(other, hint ?? rendered) : rendered;
}

function notesEqual(first: string, second: string): boolean {
  const left = splitNote(first);
  const right = splitNote(second);

  return left.body === right.body && deepEqual(left.fm ?? {}, right.fm ?? {});
}

export function contentEqual(format: Format, first: string, second: string): boolean {
  if (first === second) return true;

  try {
    switch (format) {
      case "md":
        return notesEqual(first, second);
      case "canvas":
      case "json":
        return deepEqual(JSON.parse(first), JSON.parse(second));
      case "yaml":
        return deepEqual(YAML.parse(first) ?? {}, YAML.parse(second) ?? {});
      default:
        return false;
    }
  } catch {
    return false;
  }
}
