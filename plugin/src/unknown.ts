/** Remembers the unknown values that were reported. */
export class UnknownSeen {
  private seen = new Set<string>();

  /** Returns the report message on the first call for these three values, and null after that. */
  note(what: string, id: string, value: string): string | null {
    const key = JSON.stringify([what, id, value]);

    if (this.seen.has(key)) return null;

    this.seen.add(key);

    return `unknown ${what} "${value}" for ${id}: skipped`;
  }
}
