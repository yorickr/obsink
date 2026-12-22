import YAML from "yaml";
import { contentEqual, Format, indentOf, isObj, jsonEqual, patchYaml } from "./models";
import { fastHash } from "./util";

type Obj = Record<string, any>;

export type DiffOp = "equal" | "add" | "remove";

export interface DiffLine {
  op: DiffOp;
  text: string;
}

function splitLines(inputText: string): string[] {
  if (inputText === "") return [];

  const lines = inputText.split(/\r\n|\n/);

  if (lines[lines.length - 1] === "") lines.pop();

  return lines;
}

/** A range of the old lines and the range of the new lines that replaces it. */
interface Change {
  start: number;
  end: number;
  from: number;
  to: number;
}

/** One of the two searches for a shortest edit path: the furthest point that it reached on each diagonal. */
interface Search {
  ends: Int32Array;
  // Diagonals that left the grid are not walked again.
  low: number;
  high: number;
  backwards: boolean;
}

type Point = [number, number];

/** Takes one edit step on a diagonal, then follows the equal lines. */
function step(oldLines: string[], newLines: string[], search: Search, depth: number, diagonal: number): Point {
  const { ends, backwards } = search;
  const at = ends.length / 2 - 1 + diagonal;
  const down = diagonal === -depth || (diagonal !== depth && ends[at - 1] < ends[at + 1]);
  const lineAt = (lines: string[], index: number): string => lines[backwards ? lines.length - index - 1 : index];
  let oldAt = down ? ends[at + 1] : ends[at - 1] + 1;
  let newAt = oldAt - diagonal;

  while (oldAt < oldLines.length && newAt < newLines.length && lineAt(oldLines, oldAt) === lineAt(newLines, newAt)) {
    oldAt++;
    newAt++;
  }

  ends[at] = oldAt;

  return [oldAt, newAt];
}

/** The split point, when the other search already reached the point of this one. */
function meeting(lengths: Point, search: Search, other: Search, diagonal: number, point: Point): Point | null {
  const mirrored = lengths[0] - lengths[1] - diagonal;
  const reached = other.ends[other.ends.length / 2 - 1 + mirrored] ?? -1;

  if (reached === -1) return null;

  if (search.backwards) return reached >= lengths[0] - point[0] ? [reached, reached - mirrored] : null;

  return point[0] >= lengths[0] - reached ? point : null;
}

function advance(oldLines: string[], newLines: string[], search: Search, other: Search, depth: number): Point | null {
  const lengths: Point = [oldLines.length, newLines.length];
  const front = (lengths[0] - lengths[1]) % 2 !== 0;

  for (let diagonal = -depth + search.low; diagonal <= depth - search.high; diagonal += 2) {
    const point = step(oldLines, newLines, search, depth, diagonal);

    if (point[0] > lengths[0]) search.high += 2;
    else if (point[1] > lengths[1]) search.low += 2;
    else if (front !== search.backwards) {
      const split = meeting(lengths, search, other, diagonal, point);

      if (split) return split;
    }
  }

  return null;
}

/**
 * A point on a shortest edit path between two ranges, found from both ends. null when no line is equal.
 * The CLI has the same code, so that both align equal lines alike.
 */
function middle(oldLines: string[], newLines: string[]): Point | null {
  const max = Math.ceil((oldLines.length + newLines.length) / 2);
  const search = (backwards: boolean): Search => {
    const ends = new Int32Array(2 * max + 2).fill(-1);

    ends[max + 1] = 0;

    return { ends, low: 0, high: 0, backwards };
  };
  const forward = search(false);
  const backward = search(true);

  for (let depth = 0; depth < max; depth++) {
    const split =
      advance(oldLines, newLines, forward, backward, depth) ?? advance(oldLines, newLines, backward, forward, depth);

    if (split) return split;
  }

  return null;
}

/** The two ranges without the equal lines at their start and end. */
function trimEqual(oldLines: string[], newLines: string[], range: Change): Change {
  let { start, end, from, to } = range;

  while (start < end && from < to && oldLines[start] === newLines[from]) {
    start++;
    from++;
  }

  while (start < end && from < to && oldLines[end - 1] === newLines[to - 1]) {
    end--;
    to--;
  }

  return { start, end, from, to };
}

/** Adds a change, joined with the one before it when no equal line is between them. */
function addChange(out: Change[], change: Change): void {
  const last = out[out.length - 1];

  if (last && last.end === change.start && last.to === change.from) {
    last.end = change.end;
    last.to = change.to;
  } else out.push(change);
}

/** The changes that turn the old lines into the new lines, in order. */
function changesOf(oldLines: string[], newLines: string[]): Change[] {
  const out: Change[] = [];
  const walk = (range: Change): void => {
    const { start, end, from, to } = trimEqual(oldLines, newLines, range);
    const split = start < end && from < to ? middle(oldLines.slice(start, end), newLines.slice(from, to)) : null;

    if (split) {
      walk({ start, end: start + split[0], from, to: from + split[1] });
      walk({ start: start + split[0], end, from: from + split[1], to });
    } else if (start < end || from < to) addChange(out, { start, end, from, to });
  };

  walk({ start: 0, end: oldLines.length, from: 0, to: newLines.length });

  return out;
}

export function diffLines(oldText: string, newText: string): DiffLine[] {
  const left = splitLines(oldText);
  const right = splitLines(newText);
  const out: DiffLine[] = [];
  const add = (kind: DiffOp, lines: string[]): void => {
    for (const text of lines) out.push({ "op": kind, text });
  };
  let at = 0;

  for (const change of changesOf(left, right)) {
    add("equal", left.slice(at, change.start));
    add("remove", left.slice(change.start, change.end));
    add("add", right.slice(change.from, change.to));
    at = change.end;
  }

  add("equal", left.slice(at));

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
  const lines = splitLines(sideText);

  return changesOf(splitLines(base), lines).map(({ start, end, from, to }) => ({
    start,
    end,
    lines: lines.slice(from, to),
    side,
  }));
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
