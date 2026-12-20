# Add a device

## With a pairing code

1. On the server, get a code: `mise run backend:pair`. On a server that does not run in Docker, use `obsink-server pairing-code`
2. In the plugin settings of the new device, enter the server URL.
3. Enter the code and press "Pair with code".
4. Enter the passphrase of the vault and press "Unlock and start sync".

A code works once and expires after `OBSINK_PAIRING_TTL_SECS`.

## With OIDC

1. Set up OIDC on the server. See [Set up OIDC login](set-up-oidc.md).
2. In the plugin settings of the new device, enter the server URL.
3. Press "Log in with <IdP host>". Log in in the browser. The browser returns to Obsidian.
4. Enter the passphrase and press "Unlock and start sync".

## Check

Run `obsink-server devices list`. It shows each device and its login method (`device_key` or `oidc`).
