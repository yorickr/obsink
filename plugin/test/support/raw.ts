import { Transport } from "../../src/transport";
import { b64enc } from "../../src/util";
import type { Auth } from "../../src/auth";
import type { TestServer } from "./server";

export interface RawClient {
  tr: Transport;
  messages: any[];
  push(doc: string, data: Uint8Array): Promise<any>;
  close(): void;
}

/** Opens a bare transport on the server with the session of a device. It never seals or opens anything. */
export async function rawClient(server: TestServer, auth: Auth): Promise<RawClient> {
  const messages: any[] = [];
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const tr = new Transport({
    url: server.url.replace(/^http/, "ws") + "/ws",
    auth,
    onMessage: (m) => messages.push(m),
    onOpen: open,
    onClose: () => {},
  });
  tr.start();
  await opened;
  return {
    tr,
    messages,
    push: (doc, data) => tr.request({ t: "push", doc, data: b64enc(data) }),
    close: () => tr.stop(),
  };
}
