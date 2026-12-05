import * as Y from "yjs";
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

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function jsonEqual(a: unknown, b: unknown): boolean {
  return deepEqual(a, b);
}

export function syncObjectIntoMap(map: Y.Map<any>, obj: Obj): void {
  for (const k of [...map.keys()]) if (!(k in obj)) map.delete(k);
  for (const [k, v] of Object.entries(obj)) {
    const cur = map.get(k);
    if (isObj(v)) {
      if (cur instanceof Y.Map) syncObjectIntoMap(cur, v);
      else {
        const m = new Y.Map<any>();
        map.set(k, m);
        syncObjectIntoMap(m, v);
      }
    } else if (cur instanceof Y.Map || !jsonEqual(cur, v)) {
      map.set(k, v);
    }
  }
}

export function mapToObject(map: Y.Map<any>): Obj {
  const out: Obj = {};
  for (const [k, v] of map.entries()) out[k] = v instanceof Y.Map ? mapToObject(v) : v;
  return out;
}

export function orderLike(value: any, hint: any, topOrder?: string[]): any {
  if (!isObj(value)) return value;
  const h = isObj(hint) ? hint : {};
  const out: Obj = {};
  for (const k of Object.keys(h)) if (k in value) out[k] = orderLike(value[k], h[k]);
  for (const k of topOrder ?? []) if (k in value && !(k in out)) out[k] = orderLike(value[k], undefined);
  for (const k of Object.keys(value).sort()) if (!(k in out)) out[k] = orderLike(value[k], undefined);
  return out;
}

function syncOrder(arr: Y.Array<string>, keys: string[]): void {
  const have = new Set<string>();
  for (let i = arr.length - 1; i >= 0; i--) {
    const k = arr.get(i);
    if (!keys.includes(k) || have.has(k)) arr.delete(i, 1);
    else have.add(k);
  }
  const fresh = keys.filter((k) => !have.has(k));
  if (fresh.length) arr.push(fresh);
}

function setRoot(map: Y.Map<any>, v: any): void {
  if (isObj(v)) {
    map.delete("$set");
    map.delete("$root");
    syncObjectIntoMap(map, v);
  } else if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
    for (const k of [...map.keys()]) if (k !== "$set") map.delete(k);
    let set = map.get("$set");
    if (!(set instanceof Y.Map)) {
      set = new Y.Map<any>();
      map.set("$set", set);
    }
    const want = new Set<string>(v);
    for (const k of [...set.keys()]) if (!want.has(k)) set.delete(k);
    for (const k of want) if (!set.has(k)) set.set(k, true);
  } else {
    for (const k of [...map.keys()]) if (k !== "$root") map.delete(k);
    if (!deepEqual(map.get("$root"), v)) map.set("$root", v);
  }
}

function getRoot(map: Y.Map<any>, hint: any, topOrder?: string[]): any {
  if (map.has("$set")) {
    const keys = [...(map.get("$set") as Y.Map<any>).keys()];
    const h: string[] = Array.isArray(hint) ? hint : [];
    return [...h.filter((k) => keys.includes(k)), ...keys.filter((k) => !h.includes(k)).sort()];
  }
  if (map.has("$root")) return map.get("$root");
  return orderLike(mapToObject(map), hint, topOrder);
}

export function indentOf(hint: string | null): string | number {
  if (!hint) return 2;
  const m = /^[\[{]\r?\n([ \t]+)\S/.exec(hint);
  return m ? m[1] : hint.includes("\n") ? 2 : 0;
}

function patchYaml(innerHint: string | null, obj: Obj): string {
  if (!innerHint) return Object.keys(obj).length ? YAML.stringify(obj) : "";
  const d = YAML.parseDocument(innerHint);
  if (d.errors.length || !YAML.isMap(d.contents)) return YAML.stringify(obj);
  const cur = (d.toJS() ?? {}) as Obj;
  for (const k of Object.keys(cur)) if (!(k in obj)) d.delete(k);
  for (const [k, v] of Object.entries(obj)) if (!(k in cur) || !deepEqual(cur[k], v)) d.set(k, v);
  const out = String(d);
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
  const m = FM_RE.exec(text);
  if (!m) return { fm: null, fmLen: 0, inner: "", body: text };
  const inner = m[1] ?? "";
  try {
    const parsed = inner.trim() === "" ? {} : YAML.parse(inner);
    if (parsed === null || parsed === undefined) return { fm: {}, fmLen: m[0].length, inner, body: text.slice(m[0].length) };
    if (!isObj(parsed)) return { fm: null, fmLen: 0, inner: "", body: text };
    return { fm: parsed, fmLen: m[0].length, inner, body: text.slice(m[0].length) };
  } catch {
    return { fm: null, fmLen: 0, inner: "", body: text };
  }
}

export function noteFmBlock(doc: Y.Doc, currentBlock: string): string {
  const obj = mapToObject(doc.getMap("fm"));
  const hint = currentBlock ? splitNote(currentBlock) : null;
  if (hint && hint.fm && deepEqual(hint.fm, obj)) return currentBlock;
  if (Object.keys(obj).length === 0) return "";
  const ordered = orderLike(obj, hint?.fm ?? undefined, doc.getArray<string>("fmOrder").toArray());
  return `---\n${patchYaml(hint?.fm ? hint.inner : null, ordered)}---\n`;
}

function applyNote(doc: Y.Doc, text: string, origin: string): boolean {
  const s = splitNote(text);
  doc.transact(() => {
    const fm = doc.getMap<any>("fm");
    syncObjectIntoMap(fm, s.fm ?? {});
    syncOrder(doc.getArray<string>("fmOrder"), Object.keys(s.fm ?? {}));
    applyTextDiff(doc.getText("body"), s.body);
  }, origin);
  return true;
}

function renderNote(doc: Y.Doc, hint: string | null): string {
  const cur = hint ? hint.slice(0, splitNote(hint).fmLen) : "";
  return noteFmBlock(doc, cur) + doc.getText("body").toString();
}

// ---------- canvas ----------

function applyCanvas(doc: Y.Doc, raw: string, origin: string): boolean {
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
      const map = doc.getMap<Y.Map<any>>(name);
      const ids = new Set<string>();
      for (const item of Array.isArray(list) ? list : []) {
        if (!isObj(item) || typeof item.id !== "string") continue;
        ids.add(item.id);
        let m = map.get(item.id);
        if (!(m instanceof Y.Map)) {
          m = new Y.Map<any>();
          map.set(item.id, m);
        }
        syncObjectIntoMap(m, item);
      }
      for (const k of [...map.keys()]) if (!ids.has(k)) map.delete(k);
    }
    syncObjectIntoMap(doc.getMap<any>("meta"), rest);
  }, origin);
  return true;
}

function renderCanvas(doc: Y.Doc, hint: string | null): string {
  let h: Obj = {};
  try {
    h = hint ? JSON.parse(hint) : {};
  } catch {}
  const list = (name: "nodes" | "edges") => {
    const map = doc.getMap<Y.Map<any>>(name);
    const hintArr: Obj[] = Array.isArray(h[name]) ? h[name] : [];
    const hintIds = hintArr.map((x) => x?.id);
    const ids = [...map.keys()];
    const ordered = [...hintIds.filter((i) => ids.includes(i)), ...ids.filter((i) => !hintIds.includes(i)).sort()];
    return ordered.map((id) => {
      const hn = hintArr.find((x) => x?.id === id);
      return orderLike(mapToObject(map.get(id)!), hn);
    });
  };
  const meta = orderLike(mapToObject(doc.getMap<any>("meta")), h);
  const line = (items: Obj[]) => (items.length ? "\n" + items.map((n) => "\t\t" + JSON.stringify(n)).join(",\n") + "\n\t" : "");
  const parts = [`\t"nodes":[${line(list("nodes"))}]`, `\t"edges":[${line(list("edges"))}]`];
  for (const [k, v] of Object.entries(meta)) parts.push(`\t${JSON.stringify(k)}:${JSON.stringify(v)}`);
  return `{\n${parts.join(",\n")}\n}`;
}

// ---------- json / yaml ----------

function applyData(doc: Y.Doc, format: "json" | "yaml", raw: string, origin: string): boolean {
  let v: any;
  try {
    v = format === "json" ? (raw.trim() === "" ? {} : JSON.parse(raw)) : YAML.parse(raw) ?? {};
  } catch {
    return false;
  }
  doc.transact(() => {
    setRoot(doc.getMap<any>("root"), v);
    syncOrder(doc.getArray<string>("rootOrder"), isObj(v) ? Object.keys(v) : []);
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

function renderData(doc: Y.Doc, format: "json" | "yaml", hint: string | null): string {
  const hv = parseHint(format, hint);
  const v = getRoot(doc.getMap<any>("root"), hv, doc.getArray<string>("rootOrder").toArray());
  if (format === "json") {
    const out = JSON.stringify(v, null, indentOf(hint));
    return hint?.endsWith("\n") ? out + "\n" : out;
  }
  if (isObj(v) && isObj(hv)) return patchYaml(hint, v);
  return YAML.stringify(v);
}

// ---------- dispatch ----------

export function applyFile(doc: Y.Doc, format: Format, raw: string, origin: string = LOCAL): boolean {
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

export function renderFile(doc: Y.Doc, format: Format, hint: string | null): string {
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
  for (const [k, v] of Object.entries(local)) out[k] = k in out ? mergeValues(out[k], v) : v;
  return out;
}

/**
 * Merges the objects of two files that never shared history. Keys from both stay.
 * For a key in both, `local` wins. null when the format has no keys or a text does not parse.
 */
export function mergeData(format: Format, remote: string, local: string): string | null {
  if (format !== "json" && format !== "yaml") return null;
  try {
    const parse = (t: string): unknown => (format === "json" ? (t.trim() ? JSON.parse(t) : {}) : (YAML.parse(t) ?? {}));
    const r = parse(remote);
    const l = parse(local);
    if (!isObj(r) || !isObj(l)) return null;
    const v = mergeValues(r, l);
    if (format === "yaml") return YAML.stringify(v);
    const out = JSON.stringify(v, null, indentOf(local));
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
    const v = JSON.parse(raw);
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

function stringifyLike(o: Obj, hint: string): string {
  const out = JSON.stringify(o, null, indentOf(hint));
  return hint.endsWith("\n") ? out + "\n" : out;
}

/** `applyFile` for the file at `path`, without the device-local keys. */
export function applyFileAt(doc: Y.Doc, path: string, format: Format, raw: string, origin: string = LOCAL): boolean {
  const keys = deviceLocalKeys(path);
  const o = keys.length ? jsonObject(raw) : null;
  if (o && keys.some((k) => k in o)) {
    for (const k of keys) delete o[k];
    return applyFile(doc, format, stringifyLike(o, raw), origin);
  }
  return applyFile(doc, format, raw, origin);
}

/** `renderFile` for the file at `path`, with the device-local keys of `hint`. */
export function renderFileAt(doc: Y.Doc, path: string, format: Format, hint: string | null): string {
  const rendered = renderFile(doc, format, hint);
  const keys = deviceLocalKeys(path);
  const o = keys.length ? jsonObject(rendered) : null;
  if (!o) return rendered;
  const mine = jsonObject(hint) ?? {};
  let changed = false;
  for (const k of keys) {
    if (k in mine) {
      if (!deepEqual(mine[k], o[k])) {
        o[k] = mine[k];
        changed = true;
      }
    } else if (k in o) {
      delete o[k];
      changed = true;
    }
  }
  return changed ? stringifyLike(o, hint ?? rendered) : rendered;
}

export function contentEqual(format: Format, a: string, b: string): boolean {
  if (a === b) return true;
  try {
    switch (format) {
      case "md": {
        const x = splitNote(a);
        const y = splitNote(b);
        return x.body === y.body && deepEqual(x.fm ?? {}, y.fm ?? {});
      }
      case "canvas":
      case "json":
        return deepEqual(JSON.parse(a), JSON.parse(b));
      case "yaml":
        return deepEqual(YAML.parse(a) ?? {}, YAML.parse(b) ?? {});
      default:
        return false;
    }
  } catch {
    return false;
  }
}
