import diff from "fast-diff";

export type DiffOp = "equal" | "add" | "remove";

export interface DiffLine {
  op: DiffOp;
  text: string;
}

const MAX_UNIQUE = 0xffff - 0x800;

function splitLines(text: string): string[] {
  if (text === "") return [];

  const lines = text.split(/\r\n|\n/);

  if (lines[lines.length - 1] === "") lines.pop();

  return lines;
}

function charFor(num2: number): string {
  return String.fromCharCode(num2 < 0xd800 ? num2 : num2 + 0x800);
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

    for (const line2 of lines) {
      let id = ids.get(line2);

      if (id === undefined) {
        if (table.length >= MAX_UNIQUE) return null;

        id = table.length;
        ids.set(line2, id);
        table.push(line2);
      }

      out += charFor(id);
    }

    return out;
  };
  const entryA = encode(left);
  const entryB = encode(right);

  if (entryA === null || entryB === null) {
    return [...left.map((text): DiffLine => ({ "op": "remove", text })), ...right.map((text): DiffLine => ({ "op": "add", text }))];
  }

  const out: DiffLine[] = [];

  for (const [operation, chars] of diff(entryA, entryB)) {
    const kind: DiffOp = operation === diff.EQUAL ? "equal" : operation === diff.DELETE ? "remove" : "add";

    for (const ctx of chars) out.push({ "op": kind, text: table[indexFor(ctx)] });
  }

  return out;
}

export function hasChanges(lines: DiffLine[]): boolean {
  return lines.some((list) => list.op !== "equal");
}

interface Hunk {
  start: number;
  end: number;
  lines: string[];
  side: 0 | 1;
}

function hunksOf(base: string, text: string, side: 0 | 1): Hunk[] {
  const out: Hunk[] = [];
  let i = 0;
  let cur: Hunk | null = null;

  for (const line of diffLines(base, text)) {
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
  let end = -1;

  for (const hunk of hunks) {
    if (clusters.length > 0 && hunk.start <= end) {
      clusters[clusters.length - 1].push(hunk);
      end = Math.max(end, hunk.end);
    } else {
      clusters.push([hunk]);
      end = hunk.end;
    }
  }

  return clusters;
}

/** Two sides made the same edit. */
function isSameEdit(cluster: Hunk[]): boolean {
  const [first, second] = cluster;

  return cluster.length === 2 && first.side !== second.side && first.start === second.start && first.end === second.end && first.lines.join("\n") === second.lines.join("\n");
}

/** Merges two line edits of the same base text. Returns null when two edits overlap and differ. */
export function merge3(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs || theirs === base) return ours;

  if (ours === base) return theirs;

  const baseLines = splitLines(base);
  const hunks = [...hunksOf(base, ours, 0), ...hunksOf(base, theirs, 1)].sort((first, second) => first.start - second.start || first.end - second.end);
  const out: string[] = [];
  let pos = 0;

  for (const cluster of clusterHunks(hunks)) {
    if (cluster.length > 1 && !isSameEdit(cluster)) return null;

    const pick = cluster[0];

    out.push(...baseLines.slice(pos, pick.start), ...pick.lines);
    pos = pick.end;
  }

  out.push(...baseLines.slice(pos));
  const trailing = ours !== base ? ours.endsWith("\n") : theirs.endsWith("\n");
  const body = out.join("\n");

  return out.length === 0 ? "" : trailing ? body + "\n" : body;
}
