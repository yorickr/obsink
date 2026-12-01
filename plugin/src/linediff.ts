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
