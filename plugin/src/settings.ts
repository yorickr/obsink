import { CONFIG_DIR } from "./classify";
import type { VaultFS } from "./fs";
import { compileAllowlist, type Allowlist } from "./paths";
import {
  DEFAULT_ALLOWLIST,
  LARGE_FILE_LIMIT_MIB_DEFAULT,
  LARGE_FILE_LIMIT_MIB_MAX,
  MASS_DELETE_FILE_COUNT,
  MASS_DELETE_PERCENT,
  MASS_DELETE_PERCENT_MIN_FILES,
  SETTINGS_FILE,
} from "./protocol-constants";

/** When a batch of deletes is a mass delete. */
export interface MassDeleteRule {
  fileCount: number;
  percentMinFiles: number;
  percent: number;
}

export const DEFAULT_MASS_DELETE: MassDeleteRule = {
  fileCount: MASS_DELETE_FILE_COUNT,
  percentMinFiles: MASS_DELETE_PERCENT_MIN_FILES,
  percent: MASS_DELETE_PERCENT,
};

/** `total` is the number of live files, at least 1. */
export function isMassDelete(rule: MassDeleteRule, count: number, total: number): boolean {
  return count > rule.fileCount || (count > rule.percentMinFiles && count * 100 > total * rule.percent);
}

const U32_MAX = 0xffffffff;

/** The rule from a settings value. A missing field has its default. Throws when the value is not valid. */
export function validateMassDelete(value: unknown): MassDeleteRule {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("massDelete is not an object");

  const given = value as Partial<Record<keyof MassDeleteRule, unknown>>;
  const read = (key: keyof MassDeleteRule, max: number): number => {
    const found = given[key] === undefined ? DEFAULT_MASS_DELETE[key] : given[key];

    if (typeof found !== "number" || !Number.isInteger(found) || found < 0 || found > max)
      throw new Error(`massDelete.${key} is not from 0 to ${max}`);

    return found;
  };

  return {
    fileCount: read("fileCount", U32_MAX),
    percentMinFiles: read("percentMinFiles", U32_MAX),
    percent: read("percent", 100),
  };
}

/** The settings that sync between the devices. */
export interface VaultSettings {
  largeFileLimitMiB: number;
  allowlist: readonly string[];
  massDelete: MassDeleteRule;
}

const DEFAULTS: VaultSettings = {
  largeFileLimitMiB: LARGE_FILE_LIMIT_MIB_DEFAULT,
  allowlist: DEFAULT_ALLOWLIST,
  massDelete: DEFAULT_MASS_DELETE,
};

function parseObject(text: string): Record<string, unknown> {
  const raw: unknown = JSON.parse(text);

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("not a JSON object");

  return raw as Record<string, unknown>;
}

function wholeNumber(value: unknown, name: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max)
    throw new Error(`${name} is not from 1 to ${max}`);

  return value;
}

function patternList(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some((pattern) => typeof pattern !== "string"))
    throw new Error("allowlist is not a list of patterns");

  compileAllowlist(value);

  return value;
}

/** One invalid key makes the whole file invalid. */
export function parseVaultSettings(text: string): VaultSettings {
  const {
    largeFileLimitMiB = DEFAULTS.largeFileLimitMiB,
    allowlist = DEFAULTS.allowlist,
    massDelete = DEFAULTS.massDelete,
  } = parseObject(text);

  return {
    largeFileLimitMiB: wholeNumber(largeFileLimitMiB, "largeFileLimitMiB", LARGE_FILE_LIMIT_MIB_MAX),
    allowlist: patternList(allowlist),
    massDelete: validateMassDelete(massDelete),
  };
}

export class VaultSettingsStore {
  readonly path: string;
  current: VaultSettings = DEFAULTS;
  /** The compiled `current.allowlist`. */
  allowlist: Allowlist = compileAllowlist(DEFAULTS.allowlist);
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
      if (!this.invalid)
        this.problem = `settings file is not valid, the last valid settings stay: ${error instanceof Error ? error.message : String(error)}`;

      this.invalid = true;

      return false;
    }

    this.invalid = false;
    const changed = (Object.keys(next) as (keyof VaultSettings)[]).some(
      (key) => JSON.stringify(next[key]) !== JSON.stringify(this.current[key]),
    );

    this.current = next;
    this.allowlist = compileAllowlist(next.allowlist);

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
