import diff from "fast-diff";
import YAML from "yaml";
import { contentEqual, Format, indentOf, isObj, jsonEqual, patchYaml } from "./models";
import { fastHash } from "./util";

type Obj = Record<string, any>;

export type DiffOp = "equal" | "add" | "remove";

export interface DiffLine {
  op: DiffOp;
  text: string;
}

const MAX_UNIQUE = 0xffff - 0x800;

function splitLines(inputText: string): string[] {
  if (inputText === "") return [];

  const lines = inputText.split(/\r\n|\n/);

  if (lines[lines.length - 1] === "") lines.pop();

  return lines;
}

function charFor(num: number): string {
  return String.fromCharCode(num < 0xd800 ? num : num + 0x800);
}

function indexFor(chunk: string): number {
  const num = chunk.charCodeAt(0);

  return num < 0xd800 ? num : num - 0x800;
}

export function diffLines(oldText: string, newText: string): DiffLine[] {
  const left = splitLines(oldText);
  const right = splitLines(newText);
  const ids = new Map<string, number>();
  const table: string[] = [];
  const encode = (lines: string[]): string | null => {
    let out = "";

    for (const line of lines) {
      let id = ids.get(line);

      if (id === undefined) {
        if (table.length >= MAX_UNIQUE) return null;

        id = table.length;
        ids.set(line, id);
        table.push(line);
      }

      out += charFor(id);
    }

    return out;
  };
  const encodedLeft = encode(left);
  const encodedRight = encode(right);

  if (encodedLeft === null || encodedRight === null) {
    return [
      ...left.map((lineText): DiffLine => ({ "op": "remove", text: lineText })),
      ...right.map((lineText): DiffLine => ({ "op": "add", text: lineText })),
    ];
  }

  const out: DiffLine[] = [];

  for (const [operation, chars] of diff(encodedLeft, encodedRight)) {
    const diffOp: DiffOp = operation === diff.EQUAL ? "equal" : operation === diff.DELETE ? "remove" : "add";

    for (const char of chars) out.push({ "op": diffOp, text: table[indexFor(char)] });
  }

  return out;
}

export function hasChanges(lines: DiffLine[]): boolean {
  return lines.some((line) => line.op !== "equal");
}

interface Hunk {
  start: number;
  end: number;
  lines: string[];
  side: 0 | 1;
}

function hunksOf(base: string, sideText: string, side: 0 | 1): Hunk[] {
  const out: Hunk[] = [];
  let i = 0;
  let cur: Hunk | null = null;

  for (const line of diffLines(base, sideText)) {
    if (line.op === "equal") {
      cur = null;
      i++;
      continue;
    }

    if (!cur) {
      cur = { start: i, end: i, lines: [], side };
      out.push(cur);
    }

    if (line.op === "remove") {
      i++;
      cur.end = i;
    } else cur.lines.push(line.text);
  }

  return out;
}

function clusterHunks(hunks: Hunk[]): Hunk[][] {
  const clusters: Hunk[][] = [];
  let start = -1;
  let end = -1;

  for (const hunk of hunks) {
    const samePointInsert = hunk.start === hunk.end && hunk.start === start;

    if (clusters.length > 0 && (hunk.start < end || samePointInsert)) {
      clusters[clusters.length - 1].push(hunk);
      end = Math.max(end, hunk.end);
    } else {
      clusters.push([hunk]);
      start = hunk.start;
      end = hunk.end;
    }
  }

  return clusters;
}

/** Two sides made the same edit. */
function isSameEdit(cluster: Hunk[]): boolean {
  const [leftHunk, rightHunk] = cluster;

  return (
    cluster.length === 2 &&
    leftHunk.side !== rightHunk.side &&
    leftHunk.start === rightHunk.start &&
    leftHunk.end === rightHunk.end &&
    leftHunk.lines.join("\n") === rightHunk.lines.join("\n")
  );
}

/** The lines of one cluster: its range of the base with the edits of one side, ours when it has one. */
function clusterLines(baseLines: string[], cluster: Hunk[], start: number, end: number): string[] {
  const side = Math.min(...cluster.map((hunk) => hunk.side));
  const out: string[] = [];
  let at = start;

  for (const hunk of cluster.filter((entry) => entry.side === side)) {
    out.push(...baseLines.slice(at, hunk.start), ...hunk.lines);
    at = hunk.end;
  }

  return [...out, ...baseLines.slice(at, end)];
}

/** Merges two line edits of the same base text. Returns null when two edits overlap and differ. */
export function merge3(base: string, ours: string, theirs: string): string | null {
  const overlap = clustersOf(base, ours, theirs).some((cluster) => cluster.length > 1 && !isSameEdit(cluster));

  return overlap ? null : mergeKeepingOurs(base, ours, theirs);
}

function clustersOf(base: string, ours: string, theirs: string): Hunk[][] {
  return clusterHunks(
    [...hunksOf(base, ours, 0), ...hunksOf(base, theirs, 1)].sort(
      (hunk, otherHunk) => hunk.start - otherHunk.start || hunk.end - otherHunk.end,
    ),
  );
}

/** Merges two line edits of the same base text. Where they overlap, ours stays. */
export function mergeKeepingOurs(base: string, ours: string, theirs: string): string {
  if (ours === theirs || theirs === base) return ours;

  if (ours === base) return theirs;

  const baseLines = splitLines(base);
  const out: string[] = [];
  let pos = 0;

  for (const cluster of clustersOf(base, ours, theirs)) {
    const start = cluster[0].start;
    const end = Math.max(...cluster.map((hunk) => hunk.end));

    out.push(...baseLines.slice(pos, start), ...clusterLines(baseLines, cluster, start, end));
    pos = end;
  }

  out.push(...baseLines.slice(pos));
  const trailing = ours !== base ? ours.endsWith("\n") : theirs.endsWith("\n");
  const body = out.join("\n");

  return out.length === 0 ? "" : trailing ? body + "\n" : body;
}

/** The union of two JSON arrays of plugin IDs, or null when one side is not an array. */
export function mergeIdLists(remote: string, local: string): string | null {
  try {
    const lists: unknown[] = [JSON.parse(remote), JSON.parse(local)];

    return lists.every(Array.isArray) ? JSON.stringify([...new Set(lists.flat())].sort(), null, 2) : null;
  } catch {
    return null;
  }
}

function mergeValues(remote: unknown, local: unknown): unknown {
  if (!isObj(remote) || !isObj(local)) return local;

  const out: Obj = { ...remote };

  for (const [fieldKey, value] of Object.entries(local))
    out[fieldKey] = fieldKey in out ? mergeValues(out[fieldKey], value) : value;

  return out;
}

/**
 * Merges the objects of two files that never shared history. Keys from both stay.
 * For a key in both, `local` wins. null when the format has no keys or a text does not parse.
 */
export function mergeData(format: Format, remote: string, local: string): string | null {
  if (format !== Format.Json && format !== Format.Yaml) return null;

  try {
    const parse = (rawText: string): unknown =>
      format === Format.Json ? (rawText.trim() ? JSON.parse(rawText) : {}) : (YAML.parse(rawText) ?? {});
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

function applyDiskEdit(base: Obj, disk: Obj, remote: Obj): void {
  for (const [fieldKey, fieldValue] of Object.entries(disk)) {
    const old = Object.hasOwn(base, fieldKey) ? base[fieldKey] : undefined;

    if (jsonEqual(old, fieldValue)) continue;

    if (isObj(old) && isObj(fieldValue) && isObj(remote[fieldKey])) applyDiskEdit(old, fieldValue, remote[fieldKey]);
    else remote[fieldKey] = fieldValue;
  }

  for (const fieldKey of Object.keys(base)) if (!Object.hasOwn(disk, fieldKey)) delete remote[fieldKey];
}

/**
 * The keys that the disk edit changed since the last synced text, applied on top of the doc text.
 * Keys that only the doc changed stay. null when the format has no keys or a text does not parse.
 */
export function mergeDataEdit(format: Format, base: string, disk: string, remote: string): string | null {
  if (format !== Format.Json && format !== Format.Yaml) return null;

  try {
    const parse = (rawText: string): unknown =>
      format === Format.Json ? (rawText.trim() ? JSON.parse(rawText) : {}) : (YAML.parse(rawText) ?? {});
    const baseValue = parse(base);
    const diskValue = parse(disk);
    const remoteValue = parse(remote);

    if (!isObj(baseValue) || !isObj(diskValue) || !isObj(remoteValue)) return null;

    applyDiskEdit(baseValue, diskValue, remoteValue);

    if (format === Format.Yaml) return patchYaml(disk, remoteValue);

    const out = JSON.stringify(remoteValue, null, indentOf(disk));

    return disk.endsWith("\n") ? out + "\n" : out;
  } catch {
    return null;
  }
}

/** True when the disk text is not the one that the device last wrote or read. */
export function isDiskEdit(disk: string, lastHash: string | undefined): boolean {
  return fastHash(disk) !== lastHash;
}

/**
 * The text to put into the doc for a disk edit: the disk text, plus what the doc got since `base`, the text
 * that the file and the doc last agreed on. null (skip) when the disk has no edit.
 */
export function mergeDiskEdit(
  format: Format,
  base: string | undefined,
  lastHash: string | undefined,
  disk: string,
  remote: string,
): string | null {
  if (!isDiskEdit(disk, lastHash)) return null;

  if (base === undefined || fastHash(base) !== lastHash || contentEqual(format, remote, base)) return disk;

  if (format === Format.Json || format === Format.Yaml) return mergeDataEdit(format, base, disk, remote) ?? disk;

  return mergeKeepingOurs(base, disk, remote);
}
