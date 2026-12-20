# 7. Community plugin sync is opt in for each device

## Status

Accepted.

## Context

Obsink can copy community plugins between devices. A plugin is code. A device that has the passphrase can send plugin code that other devices run.

## Decision

Plugin sync is off by default. Each device turns it on for itself. A shared list says which plugins run on all devices. Each device can override the list with "Always on here" or "Always off here".

## Considered options

- Plugin sync on for all devices by default. It lost because a bad plugin on one device would run on all devices.

## Consequences

- A new device does nothing with plugin code until you opt in.
- A device with the toggle off does not send, write or delete plugin files.
- The risk stays for devices that opt in. See [Threat model](../concepts/threat-model.md).
