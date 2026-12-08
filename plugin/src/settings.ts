import { CONFIG_DIR } from "./classify";
import type { VaultFS } from "./fs";
import { LARGE_FILE_LIMIT_MIB_DEFAULT, LARGE_FILE_LIMIT_MIB_MAX, SETTINGS_FILE } from "./protocol-constants";

/** The settings that sync between the devices. */
export interface VaultSettings {
  largeFileLimitMiB: number;
}

const DEFAULTS: VaultSettings = { largeFileLimitMiB: LARGE_FILE_LIMIT_MIB_DEFAULT };

function parseObject(text: string): Record<string, unknown> {
  const raw: unknown = JSON.parse(text);

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("not a JSON object");

  return raw as Record<string, unknown>;
}

function wholeNumber(value: unknown, name: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} is not from 1 to ${max}`);

  return value;
}

/** One invalid key makes the whole file invalid. */
export function parseVaultSettings(text: string): VaultSettings {
  const { largeFileLimitMiB = DEFAULTS.largeFileLimitMiB } = parseObject(text);

  return { largeFileLimitMiB: wholeNumber(largeFileLimitMiB, "largeFileLimitMiB", LARGE_FILE_LIMIT_MIB_MAX) };
}

export class VaultSettingsStore {
  readonly path: string;
  current: VaultSettings = DEFAULTS;
  /** Why the file is not valid. Set only by the reload that found it so. */
  problem: string | null = null;
  private invalid = false;

  constructor(configDir: string = CONFIG_DIR) {
    this.path = `${configDir}/${SETTINGS_FILE}`;
  }

  get largeFileBytes(): number {
    return this.current.largeFileLimitMiB * 1024 * 1024;
  }

  /** Reads the file again. A missing file gives the defaults. An invalid one keeps the last valid values.
   *  Returns true when a value changed. */
  async reload(vaultFs: VaultFS): Promise<boolean> {
    this.problem = null;
    let next: VaultSettings;

    try {
      next = (await vaultFs.stat(this.path)) ? parseVaultSettings(await vaultFs.read(this.path)) : DEFAULTS;
    } catch (error) {
      if (!this.invalid) this.problem = `settings file is not valid, the last valid settings stay: ${error instanceof Error ? error.message : String(error)}`;

      this.invalid = true;

      return false;
    }

    this.invalid = false;
    const changed = (Object.keys(next) as (keyof VaultSettings)[]).some((key) => next[key] !== this.current[key]);

    this.current = next;

    return changed;
  }

  /** Writes the patch into the file. Unknown keys stay. */
  async save(vaultFs: VaultFS, patch: Partial<VaultSettings>): Promise<void> {
    let base: object = this.current;

    try {
      const text = await vaultFs.read(this.path);

      parseVaultSettings(text);
      base = parseObject(text);
    } catch {
      // A missing or invalid file is replaced by the current values.
    }

    await vaultFs.write(this.path, JSON.stringify({ ...base, ...patch }, null, 2));
  }
}
