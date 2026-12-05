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

function charFor(n: number): string {
  return String.fromCharCode(n < 0xd800 ? n : n + 0x800);
}

function indexFor(c: string): number {
  const n = c.charCodeAt(0);
  return n < 0xd800 ? n : n - 0x800;
}

export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const ids = new Map<string, number>();
  const table: string[] = [];
  const encode = (lines: string[]): string | null => {
    let out = "";
    for (const l of lines) {
      let id = ids.get(l);
      if (id === undefined) {
        if (table.length >= MAX_UNIQUE) return null;
        id = table.length;
        ids.set(l, id);
        table.push(l);
      }
      out += charFor(id);
    }
    return out;
  };
  const ea = encode(a);
  const eb = encode(b);
  if (ea === null || eb === null) {
    return [...a.map((text): DiffLine => ({ op: "remove", text })), ...b.map((text): DiffLine => ({ op: "add", text }))];
  }
  const out: DiffLine[] = [];
  for (const [op, chars] of diff(ea, eb)) {
    const kind: DiffOp = op === diff.EQUAL ? "equal" : op === diff.DELETE ? "remove" : "add";
    for (const c of chars) out.push({ op: kind, text: table[indexFor(c)] });
  }
  return out;
}

export function hasChanges(lines: DiffLine[]): boolean {
  return lines.some((l) => l.op !== "equal");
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
  for (const l of diffLines(base, text)) {
    if (l.op === "equal") {
      cur = null;
      i++;
      continue;
    }
    if (!cur) {
      cur = { start: i, end: i, lines: [], side };
      out.push(cur);
    }
    if (l.op === "remove") {
      i++;
      cur.end = i;
    } else cur.lines.push(l.text);
  }
  return out;
}

/** Merges two line edits of the same base text. Returns null when two edits overlap and differ. */
export function merge3(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  const baseLines = splitLines(base);
  const hunks = [...hunksOf(base, ours, 0), ...hunksOf(base, theirs, 1)].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: string[] = [];
  let pos = 0;
  for (let k = 0; k < hunks.length; ) {
    const cluster = [hunks[k++]];
    let end = cluster[0].end;
    while (k < hunks.length && hunks[k].start <= end) {
      end = Math.max(end, hunks[k].end);
      cluster.push(hunks[k++]);
    }
    let pick = cluster[0];
    if (cluster.length > 1) {
      const same = cluster.length === 2 && cluster[0].side !== cluster[1].side && cluster[0].start === cluster[1].start && cluster[0].end === cluster[1].end && cluster[0].lines.join("\n") === cluster[1].lines.join("\n");
      if (!same) return null;
    }
    out.push(...baseLines.slice(pos, pick.start), ...pick.lines);
    pos = pick.end;
  }
  out.push(...baseLines.slice(pos));
  const trailing = ours !== base ? ours.endsWith("\n") : theirs.endsWith("\n");
  const body = out.join("\n");
  return out.length === 0 ? "" : trailing ? body + "\n" : body;
}
