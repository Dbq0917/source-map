import type { SourceMapInput } from '@jridgewell/trace-mapping';

/**
 * One business bundle's source map plus the identity needed to keep it
 * distinguishable when every bundle ships identically named files.
 */
export interface BundleMapInput {
  /**
   * Stable identifier of the business bundle (e.g. the package/bundle name).
   * Sources are namespaced with this id so that `index.ts` from 40 bundles
   * can never resolve to another bundle's `sourcesContent`.
   */
  bundleId: string;
  /**
   * Any input accepted by `@jridgewell/trace-mapping` (raw v3 object, JSON
   * string, decoded map, or `TraceMap`).
   */
  map: SourceMapInput;
}

/**
 * A merged map carrying the bundle provenance of every source.
 */
export interface MergedCrashMap {
  version: 3;
  file?: string | null;
  names: string[];
  /**
   * Every source is prefixed with its bundle id: `<bundleId>/<original source>`.
   */
  sources: string[];
  sourcesContent: (string | null)[];
  mappings: unknown[][];
  /** bundleId used for each entry in `sources`, same length and order. */
  sourceBundles: string[];
  /** Bundle ids included in the merge, in insertion order. */
  bundleIds: string[];
}

export interface CrashFrame {
  /** 1-based generated line, matching how stack frames report positions. */
  line: number;
  /** 0-based generated column. */
  column: number;
}

export interface SymbolicatedFrame {
  bundleId: string | null;
  source: string | null;
  /** 1-based original line. */
  line: number | null;
  column: number | null;
  name: string | null;
  /** Full source text of the owning bundle's file. */
  sourceContent: string | null;
  /** The exact line of source text that the frame points at. */
  sourceLineText: string | null;
}
