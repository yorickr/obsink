export interface VaultFS {
  list(): Promise<string[]>;
  stat(path: string): Promise<{ mtime: number; size: number } | null>;
  read(path: string): Promise<string>;
  readBinary(path: string): Promise<Uint8Array>;
  write(path: string, content: string): Promise<void>;
  writeBinary(path: string, data: Uint8Array): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  pruneEmptyDirs(path: string): Promise<void>;
}
