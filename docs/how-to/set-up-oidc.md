# Set up OIDC login

## On the IdP

1. Make a public OAuth client for the plugin and the CLI.
2. Allow the redirect `obsidian://obsink/oauth` for the plugin.
   For the CLI, allow the loopback redirect `http://127.0.0.1:<port>/callback` (any port). The CLI uses it when the IdP has no device grant.
3. Allow the scopes `openid` and `offline_access`.
4. Find the `sub` value of each user who may log in.

## On the server

Set these variables, then start the server:

```
OBSINK_OIDC_ISSUER=<issuer url>
OBSINK_OIDC_CLIENT_ID=<client id>
OBSINK_OIDC_ALLOWED_SUBS=<sub>,<sub>
```

The server refuses to start when OIDC is on and `OBSINK_OIDC_ALLOWED_SUBS` is empty. See [Configuration](../reference/configuration.md) for the other OIDC variables.

## On a device

Plugin: press "Log in with <IdP host>". CLI: `obsink login --server <url>`. See [Add a device](add-a-device.md).

## Try it with Pocket ID

`mise run backend` starts the server with Pocket ID as a local IdP. See [CONTRIBUTING.md](../../CONTRIBUTING.md#local-oidc-test-with-pocket-id).
