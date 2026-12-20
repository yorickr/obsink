# 4. Two login methods: OIDC and device key

## Status

Accepted.

## Context

A device must prove its identity to the server. A long-lived device token that works until someone revokes it is a risk when it leaks. Some self-hosters have an identity provider (IdP). Others do not.

## Decision

OIDC is the main login method. The server accepts an access token from the IdP, and an allowlist of `sub` values says who may log in. The device key is the older method. It stays because it is simple and secure: the device makes a key pair, the private key never leaves the device, and the server stores only the public key. Both methods give a short-lived session that the server keeps in memory.

## Considered options

- OIDC only, with the device key dropped. It lost because a self-hoster without an IdP could not run Obsink.

## Consequences

- The server has two login paths to keep correct and to test.
- The settings tab shows the methods that the server enables.
- A device is listed by the method that it used. The server can revoke a device with either method.
