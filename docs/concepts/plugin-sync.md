# Plugin sync

**Summary:** Obsink can copy community plugins between devices. It is off by default. A shared list says which plugins run on all devices. Each device can override the list.

## What syncs

- The settings file of each plugin (`data.json`) always syncs, except for Obsink itself.
- All other plugin files sync when "Install and update plugins from other devices" is on. A device uploads all installed plugins. It downloads only the plugins that run on it.
- With the toggle off, the device does not send, write or delete plugin files, and does not change which plugins run.
- Folders `node_modules`, `.git`, `cache` and `index`, and files over 50 MiB, do not sync.
- The CLI always syncs plugin files.

## Shared list and override

- `obsink-plugins.json` in the config folder lists the plugin IDs that run on all devices. It syncs. Lists from two devices merge as a set.
- `community-plugins.json` is per device and does not sync. With the toggle on, Obsink writes it.
- Override per device: "Always on here" or "Always off here". A plugin without override follows the shared list.
- A plugin runs on a device when its override is on, or when it has no override and it is in the shared list. Mobile never runs a desktop-only plugin.
- A change that you make in the Community plugins tab of Obsidian changes the shared list, unless the plugin has an override here.
- First start with the toggle on, when no list exists: Obsink makes the list from the local plugins.

## Settings tab

With the toggle on, the tab shows each plugin with "Enabled on all devices", "On this device" and "Delete". "Delete" disables the plugin, deletes its files here and on the server, and removes it from the shared list. A device with the override "off" keeps its files.

## Send and receive

- Send: a device uploads the files of one plugin after they stay unchanged for 3 seconds, with `manifest.json` last. It uploads only when the local manifest has a `version`, and the server has no manifest or an older version. The same version with other bytes does not upload.
- Receive: a device downloads all changed files of one plugin first. It writes the other files, then `manifest.json` last. A failed download stops the bundle until the next resync.
- Rollback check: a bundle with a lower version than the installed one applies only when the revision of its manifest entry on the server is higher than the revision of the last bundle that the device applied.

```mermaid
flowchart TD
  subgraph Send
    S1["files unchanged for 3 s"] --> S2{"manifest parses<br/>and has a version?"}
    S2 -- no --> S5["no upload"]
    S2 -- yes --> S3{"server has no manifest<br/>or an older version?"}
    S3 -- no --> S5
    S3 -- yes --> S4["upload files, manifest last"]
  end
  subgraph Receive
    R1["download all changed files"] --> R2{"all ok?"}
    R2 -- no --> R5["stop until next resync"]
    R2 -- yes --> R3["write other files"]
    R3 --> R4["write manifest last"]
  end
```

## Apply to the running Obsidian

- New bundle: the plugin reloads a running plugin, or enables it.
- Enabled set: each installed plugin that runs here is enabled. Each other plugin is disabled.
- Remote delete of plugin files: the plugin is disabled first.
- A change of a plugin settings file reloads the plugin after 1 second. It waits while the settings tab of that plugin is open. After 3 reloads in 5 minutes, the plugin gets no more reloads and you get a "restart" notice.
- A change of core settings (core plugins, app, appearance, hotkeys) reloads Obsidian when it is in the background or you did no input for 60 seconds. Otherwise a notice has a "Reload now" button.
- A missing internal function of Obsidian gives a "restart Obsidian" notice.

## Risk

A device that has the passphrase can send plugin code that other devices run. See the [threat model](threat-model.md).

Why it is opt in: see [decision 7](../adr/0007-plugin-sync-is-opt-in-per-device.md).
