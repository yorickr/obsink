import type { App } from "obsidian";
import { describe, expect, it } from "vitest";
import { ObsidianInternals } from "../src/obsidian-internals";

const internals = (app: object) => new ObsidianInternals(app as App);

describe("ObsidianInternals", () => {
  it("supports only when every named method is a function", () => {
    const full = internals({ plugins: { loadManifests() {}, enablePlugin() {} } });

    expect(full.supports("loadManifests", "enablePlugin")).toBe(true);
    expect(full.supports("loadManifests", "disablePlugin")).toBe(false);
    expect(internals({}).supports("loadManifests")).toBe(false);
  });

  it("returns no manifests without a plugin manager", () => {
    expect(internals({}).manifests()).toEqual({});
  });

  it("lists the running plugins", () => {
    const app = internals({ plugins: { plugins: { foo: {} } } });

    expect(app.runningIds()).toEqual(["foo"]);
    expect(app.isRunning("foo")).toBe(true);
    expect(app.isRunning("bar")).toBe(false);
  });

  it("refills the enabled set in place, and ignores another type", () => {
    const enabled = new Set(["old"]);
    const list = ["old"];

    internals({ plugins: { enabledPlugins: enabled } }).setEnabledPlugins(new Set(["new"]));
    internals({ plugins: { enabledPlugins: list } }).setEnabledPlugins(new Set(["new"]));
    expect([...enabled]).toEqual(["new"]);
    expect(list).toEqual(["old"]);
  });

  it("removes the changed listener with offref", () => {
    const removed: unknown[] = [];
    const off = internals({
      plugins: { on: () => "ref", offref: (ref: unknown) => removed.push(ref) },
    }).onPluginsChanged(() => {});

    off!();
    expect(removed).toEqual(["ref"]);
    expect(internals({ plugins: { on: () => "ref" } }).onPluginsChanged(() => {})).toBeNull();
  });

  it("reports an open settings tab", () => {
    const open = { setting: { activeTab: { id: "foo" }, containerEl: { isConnected: true } } };
    const closed = { setting: { activeTab: { id: "foo" }, containerEl: { isConnected: false } } };
    const throwing = {
      get setting(): never {
        throw new Error("no setting");
      },
    };

    expect(internals(open).settingsTabOpen("foo")).toBe(true);
    expect(internals(open).settingsTabOpen("bar")).toBe(false);
    expect(internals(closed).settingsTabOpen("foo")).toBe(false);
    expect(internals(throwing).settingsTabOpen("foo")).toBe(false);
  });

  it("reloads the app through the command", () => {
    expect(internals({ commands: { executeCommandById: (id: string) => id === "app:reload" } }).reloadApp()).toBe(true);
    expect(internals({ commands: {} }).reloadApp()).toBe(false);
    expect(internals({}).reloadApp()).toBe(false);
  });

  it("returns no full path without getFullPath, and listens on raw", () => {
    const events: string[] = [];
    const app = internals({ vault: { adapter: {}, on: (name: string) => events.push(name) } });

    expect(app.fullPath("a")).toBeNull();
    app.onRawChange(() => {});
    expect(events).toEqual(["raw"]);
  });
});
