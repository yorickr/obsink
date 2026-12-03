import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const rootDir = new URL("../../../", import.meta.url).pathname;
export const targetDir = process.env.CARGO_TARGET_DIR ?? join(rootDir, "target");
export const serverBin = process.env.OBSINK_SERVER_BIN ?? join(targetDir, "debug/obsink-server");
export const cliBin = process.env.OBSINK_CLI_BIN ?? join(targetDir, "debug/obsink");
export const issuerBin = join(targetDir, "debug/examples/mock_issuer");

/** Builds the server, the CLI and the examples once, when a binary is missing. */
export function ensureBinaries(): void {
  if (existsSync(serverBin) && existsSync(cliBin) && existsSync(issuerBin)) return;
  const args = ["build", "-p", "obsink-server", "-p", "obsink", "--bins", "--examples"];
  try {
    execFileSync("cargo", args, { cwd: rootDir, stdio: "inherit" });
  } catch {
    execFileSync("mise", ["exec", "--", "cargo", ...args], { cwd: rootDir, stdio: "inherit" });
  }
}
