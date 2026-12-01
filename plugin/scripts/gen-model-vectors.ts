import * as Y from "yjs";
import { writeFileSync, readFileSync } from "node:fs";
import { applyFile, renderFile } from "../src/models";
import { SodiumCodec } from "../src/crypto";
import { b64enc } from "../src/util";
import { cases } from "./model-cases";

const VEC = process.env.OBSYNC_VECTORS!;
const hexOf = (u: Uint8Array) => Buffer.from(u).toString("hex");
const crypto = JSON.parse(readFileSync(`${VEC}/crypto.json`, "utf8"));
const master = Uint8Array.from(Buffer.from(crypto.master_key_hex, "hex"));
const codec = await SodiumCodec.create(master);
codec.useFixedNonceForTests(Uint8Array.from(Buffer.from(crypto.nonce_hex, "hex")));
const DOC_ID = "00112233445566778899aabbccddeeff";

const out = cases.map((c) => {
  const doc = new Y.Doc();
  applyFile(doc, c.format, c.base, "local");
  const updateBase = Y.encodeStateAsUpdate(doc);
  const svBase = Y.encodeStateVector(doc);
  const renderedBase = renderFile(doc, c.format, null);
  applyFile(doc, c.format, c.edited, "local");
  const updateFull = Y.encodeStateAsUpdate(doc);
  const updateEdit = Y.encodeStateAsUpdate(doc, svBase);
  return {
    ...c,
    update_base: b64enc(updateBase),
    update_edit: b64enc(updateEdit),
    update_full: b64enc(updateFull),
    rendered_base: renderedBase,
    rendered_edit_hint: renderFile(doc, c.format, c.base),
    rendered_edit_nohint: renderFile(doc, c.format, null),
    sealed_snapshot_hex: hexOf(codec.seal("snapshot", DOC_ID, updateFull)),
  };
});

writeFileSync(`${VEC}/models.json`, JSON.stringify({ doc_id: DOC_ID, cases: out }, null, 1) + "\n");
console.log(`wrote ${out.length} model vectors`);
