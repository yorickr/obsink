export function normalizePath(p: string): string {
  let s = p.replace(/\\/g, "/").normalize("NFC");
  s = s.replace(/\/+/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  s = s.replace(/^\/+/, "").replace(/\/+$/, "");
  const segs = s.split("/");
  if (s === "" || segs.some((x) => x === "" || x === ".." || x === ".")) throw new Error(`invalid path: ${p}`);
  return s;
}

export function foldPath(p: string): string {
  return normalizePath(p).toLowerCase().normalize("NFC");
}

export function extOf(p: string): string {
  const base = p.slice(p.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");
  return i <= 0 ? "" : base.slice(i + 1).toLowerCase();
}

export function dirOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

export function baseOf(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1);
}
