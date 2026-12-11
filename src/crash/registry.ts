import { TraceMap, originalPositionFor, sourceContentFor } from '@jridgewell/trace-mapping';

import { packCrashMap, unpackCrashMap } from './compression';
import { hashString } from './hash';
import type { CrashFrame, MergedCrashMap, SymbolicatedFrame } from './types';
import { splitNamespacedSource } from './merge';

interface RegisteredEntry {
  key: string;
  version: string;
  hash: string;
  /** Decoded map shared by every open session; parsed at most once. */
  trace: TraceMap;
  sourceBundles: string[];
  openSessions: Set<CrashMapSession>;
}

export interface RegistryStats {
  entries: number;
  openSessions: number;
}

/**
 * Holds at most one parsed map per distinct (appVersion, content hash).
 *
 * The previous implementation keyed on nothing and reused one consumer
 * forever, so the first query after a push still hit the previous bundle.
 * Keying on version + content hash makes a new push miss the cache by
 * construction: no process restart required.
 */
export class CrashMapRegistry {
  private entries = new Map<string, RegisteredEntry>();

  async publish(version: string, merged: MergedCrashMap): Promise<CrashMapSession> {
    const hash = contentHash(merged);
    const key = registryKey(version, hash);
    const existing = this.entries.get(key);
    if (existing) {
      return this.createSession(existing);
    }

    // Round-trip through the packed artifact so the in-memory trace is built
    // from exactly the bytes shipped to panels, and decoded mappings survive.
    const packed = await packCrashMap(merged);
    const restored = await unpackCrashMap(packed);
    const trace = new TraceMap(restored as any);

    const entry: RegisteredEntry = {
      key,
      version,
      hash,
      trace,
      sourceBundles: restored.sourceBundles,
      openSessions: new Set(),
    };
    this.entries.set(key, entry);

    const session = this.createSession(entry);
    // Publish hands ownership to the caller; they must release it on close.
    return session;
  }

  open(version: string, hash?: string): CrashMapSession {
    let entry: RegisteredEntry | undefined;
    if (hash) {
      entry = this.entries.get(registryKey(version, hash));
    } else {
      entry = this.latestEntryForVersion(version);
    }

    if (!entry) {
      throw new Error(
        hash
          ? `No crash map registered for version "${version}" (hash ${hash}).`
          : `No crash map registered for version "${version}".`,
      );
    }
    return this.createSession(entry);
  }

  has(version: string, hash?: string): boolean {
    if (hash) {
      return this.entries.has(registryKey(version, hash));
    }
    return this.latestEntryForVersion(version) != null;
  }

  /**
   * Drops every trace of a version. Used when a rollout is fully replaced and
   * its maps must leave memory even if a session was left open.
   */
  evictVersion(version: string): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.version === version) {
        for (const session of entry.openSessions) {
          session.detach();
        }
        this.entries.delete(key);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      for (const session of entry.openSessions) {
        session.detach();
      }
    }
    this.entries.clear();
  }

  stats(): RegistryStats {
    let openSessions = 0;
    for (const entry of this.entries.values()) {
      openSessions += entry.openSessions.size;
    }
    return { entries: this.entries.size, openSessions };
  }

  private latestEntryForVersion(version: string): RegisteredEntry | undefined {
    let latest: RegisteredEntry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.version === version) latest = entry;
    }
    return latest;
  }

  private createSession(entry: RegisteredEntry): CrashMapSession {
    const session = new CrashMapSession(entry);
    entry.openSessions.add(session);
    return session;
  }

  release(session: CrashMapSession): void {
    const entry = this.entries.get(session.key);
    if (!entry) return;
    entry.openSessions.delete(session);
    session.detach();
  }
}

/**
 * One panel open. All sessions of the same map version share a single
 * parsed `TraceMap`, and closing a panel drops only the session shell,
 * allowing the retained memory to be collected instead of stacking up.
 */
export class CrashMapSession {
  private entry: RegisteredEntry | null;
  readonly key: string;
  readonly version: string;
  readonly hash: string;

  constructor(entry: RegisteredEntry) {
    this.entry = entry;
    this.key = entry.key;
    this.version = entry.version;
    this.hash = entry.hash;
  }

  get trace(): TraceMap {
    if (!this.entry) {
      throw new Error('This crash map session has been closed.');
    }
    return this.entry.trace;
  }

  get sourceBundles(): string[] {
    if (!this.entry) {
      throw new Error('This crash map session has been closed.');
    }
    return this.entry.sourceBundles;
  }

  get closed(): boolean {
    return this.entry === null;
  }

  symbolicate(frame: CrashFrame): SymbolicatedFrame {
    return symbolicateSession(this, frame);
  }

  symbolicateAll(frames: CrashFrame[]): SymbolicatedFrame[] {
    const results: SymbolicatedFrame[] = [];
    for (const frame of frames) {
      results.push(this.symbolicate(frame));
    }
    return results;
  }

  detach(): void {
    this.entry = null;
  }
}

function registryKey(version: string, hash: string): string {
  return `${version}::${hash}`;
}

function contentHash(merged: MergedCrashMap): string {
  // Hash the stable, identity-bearing parts. Mappings are included via JSON
  // of sources/names plus the decoded mapping structure.
  return hashString(
    JSON.stringify({
      sources: merged.sources,
      names: merged.names,
      sourceBundles: merged.sourceBundles,
      mappings: merged.mappings,
    }),
  );
}

function symbolicateSession(session: CrashMapSession, frame: CrashFrame): SymbolicatedFrame {
  const trace = session.trace;
  const position = originalPositionFor(trace, {
    line: frame.line,
    column: frame.column,
  }) as { source: string | null; line: number | null; column: number | null; name: string | null };

  const empty: SymbolicatedFrame = {
    bundleId: null,
    source: null,
    line: null,
    column: null,
    name: null,
    sourceContent: null,
    sourceLineText: null,
  };

  if (!position.source) {
    return empty;
  }

  const { bundleId, source } = splitNamespacedSource(position.source);
  const sourceContent = sourceContentFor(trace, position.source) ?? null;

  let sourceLineText: string | null = null;
  if (sourceContent && position.line != null) {
    sourceLineText = sourceContent.split('\n')[position.line - 1] ?? null;
  }

  return {
    bundleId,
    source,
    line: position.line,
    column: position.column,
    name: position.name,
    sourceContent,
    sourceLineText,
  };
}
