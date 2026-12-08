import { waitFor, settle, type TestClient } from "./client";

export async function converged(cs: TestClient[], ms = 30000): Promise<void> {
  const same = () => {
    const [first, ...rest] = cs;
    const paths = first.fs.paths();
    return rest.every((c) => c.fs.paths().join("\n") === paths.join("\n") && paths.every((p) => c.fs.text(p) === first.fs.text(p)));
  };
  await waitFor(() => same() && cs.every((c) => c.engine.connected && c.engine.summary().working === 0), "vaults converged", ms);
  await settle(600);
  await waitFor(same, "vaults still equal", 5000);
}

export function folded(paths: string[]): string[] {
  return paths.map((p) => p.toLowerCase());
}
