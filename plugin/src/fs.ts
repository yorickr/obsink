export interface VaultFS {
  list(): Promise<string[]>;
  stat(path: string): Promise<{ mtime: number; size: number } | null>;
  read(path: string): Promise<string>;
  readBinary(path: string): Promise<Uint8Array>;
  /** Writes the text. When `base` is set and the file now holds other text, keeps that text and returns false. */
  write(path: string, content: string, base?: string): Promise<boolean>;
  writeBinary(path: string, blobBytes: Uint8Array): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  pruneEmptyDirs(path: string): Promise<void>;
}
