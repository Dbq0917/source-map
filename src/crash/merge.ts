import { TraceMap, eachMapping, sourceContentFor } from '@jridgewell/trace-mapping';
import { GenMapping, addMapping, setSourceContent, toDecodedMap } from '@jridgewell/gen-mapping';

import type { BundleMapInput, MergedCrashMap } from './types';

const NAMESPACE_SEPARATOR = '/';

/**
 * Builds a namespaced source path. The leading separator keeps the prefix
 * absolute-ish and immune to relative path resolution collapsing `..`.
 */
export function namespacedSource(bundleId: string, source: string): string {
  return NAMESPACE_SEPARATOR + bundleId + NAMESPACE_SEPARATOR + source;
}

/**
 * Splits a namespaced source produced by {@link namespacedSource} back into
 * its owning bundle id and the original, in-bundle source path.
 */
export function splitNamespacedSource(namespaced: string | null): {
  bundleId: string;
  source: string;
} {
  if (namespaced == null) {
    return { bundleId: '', source: '' };
  }
  const withoutLeading =
    namespaced.charAt(0) === NAMESPACE_SEPARATOR ? namespaced.slice(1) : namespaced;
  const separator = withoutLeading.indexOf(NAMESPACE_SEPARATOR);
  if (separator === -1) {
    return { bundleId: '', source: withoutLeading };
  }
  return {
    bundleId: withoutLeading.slice(0, separator),
    source: withoutLeading.slice(separator + 1),
  };
}

/**
 * Merges any number of per-bundle maps into one map while guaranteeing that
 * each source keeps both its bundle identity and its own `sourcesContent`.
 *
 * Merely concatenating maps breaks as soon as two bundles contain the same
 * file name: mappings point at the right line index, but source lookup by bare
 * file name lands on whichever bundle was merged last. Namespacing every
 * source makes identity part of the key instead of an afterthought.
 */
export function mergeBundleMaps(bundles: BundleMapInput[]): MergedCrashMap {
  const gen = new GenMapping({ file: 'crash-bundle.js' });
  const seenBundles = new Set<string>();
  const bundleIds: string[] = [];

  for (const { bundleId, map } of bundles) {
    if (!bundleId) {
      throw new Error('Every bundle map must declare a non-empty bundleId.');
    }
    if (seenBundles.has(bundleId)) {
      throw new Error(`Duplicate bundleId "${bundleId}" while merging crash maps.`);
    }
    seenBundles.add(bundleId);
    bundleIds.push(bundleId);

    const trace = new TraceMap(map);
    const ownedSources = new Map<string, string>();

    eachMapping(trace, (mapping) => {
      if (mapping.source == null || mapping.originalLine == null) {
        return;
      }

      const source = namespacedSource(bundleId, mapping.source);
      ownedSources.set(source, mapping.source);
      const baseMapping = {
        generated: { line: mapping.generatedLine, column: mapping.generatedColumn },
        source,
        original: { line: mapping.originalLine, column: mapping.originalColumn ?? 0 },
      };
      if (mapping.name != null) {
        addMapping(gen, { ...baseMapping, name: mapping.name });
      } else {
        addMapping(gen, baseMapping);
      }
    });

    for (const [namespaced, originalSource] of ownedSources) {
      const content: string | null = sourceContentFor(trace, originalSource);
      if (content != null) {
        setSourceContent(gen, namespaced, content);
      }
    }
  }

  const decoded = toDecodedMap(gen);

  // Re-derive sourceBundles in the exact source array order emitted by
  // gen-mapping (insertion order), since callers index it by source index.
  const orderedBundles = decoded.sources.map(
    (source) => splitNamespacedSource(source).bundleId,
  ) as string[];

  return {
    version: 3,
    file: decoded.file,
    names: decoded.names.slice(),
    sources: decoded.sources.slice() as string[],
    sourcesContent: (decoded.sourcesContent ?? decoded.sources.map(() => null)).slice(),
    mappings: decoded.mappings.map((line) => line.slice()) as unknown[][],
    sourceBundles: orderedBundles,
    bundleIds,
  };
}
