import { spawn } from "node:child_process";
import { ensureBinaries, issuerBin } from "./binaries";

export interface TestIssuer {
  url: string;
  stop(): void;
}

/** Starts the mock OpenID Connect issuer from `server/examples/mock_issuer.rs`. */
export async function startIssuer(): Promise<TestIssuer> {
  ensureBinaries();
  const proc = spawn(issuerBin, [], { stdio: ["ignore", "pipe", "inherit"] });
  const url = await new Promise<string>((resolve, reject) => {
    let buf = "";
    proc.stdout!.on("data", (d) => {
      buf += d.toString();
      const m = /issuer (\S+)\n/.exec(buf);
      if (m) resolve(m[1]);
    });
    proc.on("exit", () => reject(new Error("issuer exited")));
  });
  return { url, stop: () => proc.kill() };
}

export function oidcEnv(issuer: TestIssuer): Record<string, string> {
  return { OBSINK_OIDC_ISSUER: issuer.url, OBSINK_OIDC_CLIENT_ID: "obsink", OBSINK_OIDC_ALLOWED_SUBS: "user-1" };
}

/** Starts the mock issuer and returns it with the server env that turns OIDC on. */
export async function withOidc(): Promise<{ issuer: TestIssuer; env: Record<string, string> }> {
  const issuer = await startIssuer();
  return { issuer, env: oidcEnv(issuer) };
}
