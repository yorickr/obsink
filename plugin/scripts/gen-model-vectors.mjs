import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dir = new URL("../node_modules/.obsink-gen/", import.meta.url).pathname;
mkdirSync(dir, { recursive: true });
const outfile = join(dir, "gen.mjs");
await build({
  entryPoints: [new URL("./gen-model-vectors.ts", import.meta.url).pathname],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile,
  packages: "external",
  logLevel: "error",
});
process.env.OBSINK_VECTORS = new URL("../../protocol/vectors", import.meta.url).pathname;
await import(pathToFileURL(outfile).href);
