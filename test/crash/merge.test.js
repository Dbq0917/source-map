'use strict';

const assert = require('assert');
const { TraceMap, originalPositionFor, sourceContentFor } = require('@jridgewell/trace-mapping');

const {
  mergeBundleMaps,
  namespacedSource,
  splitNamespacedSource,
} = require('../../src/crash/merge');
const { buildBundleScenario, buildBundleMap } = require('./fixtures');

describe('crash mergeBundleMaps', () => {
  it('namespaces every source by bundle id so identical file names never collide', () => {
    const { bundles, fileNames } = buildBundleScenario();
    const merged = mergeBundleMaps(bundles);

    assert.equal(merged.bundleIds.length, bundles.length);
    // 40 bundles x 6 identical file names = 240 distinct namespaced sources.
    assert.equal(merged.sources.length, bundles.length * fileNames.length);
    assert.equal(new Set(merged.sources).size, merged.sources.length);

    for (const { bundleId } of bundles) {
      for (const fileName of fileNames) {
        assert.ok(
          merged.sources.includes(namespacedSource(bundleId, fileName)),
          `missing namespaced source for ${bundleId}/${fileName}`
        );
      }
    }
  });

  it('symbolicates every frame to its owning bundle with correct line and source text', () => {
    const { bundles, frames } = buildBundleScenario();
    const merged = mergeBundleMaps(bundles);
    const trace = new TraceMap(merged);

    for (const frame of frames) {
      const position = originalPositionFor(trace, { line: frame.line, column: frame.column });
      const { bundleId, source } = splitNamespacedSource(position.source);
      const content = sourceContentFor(trace, position.source);

      assert.equal(bundleId, frame.expect.bundleId);
      assert.equal(source, frame.expect.fileName);
      assert.equal(position.line, frame.expect.originalLine);
      assert.equal(content, frame.expect.sourceContent);
      assert.equal(
        content.split('\n')[position.line - 1],
        frame.expect.sourceContent.split('\n')[frame.expect.originalLine - 1]
      );
    }
  });

  it('keeps per-bundle sourcesContent even when the same file name appears in every bundle', () => {
    const first = buildBundleMap('alpha', 10, 0);
    const second = buildBundleMap('omega', 10, 60);
    const merged = mergeBundleMaps([
      { bundleId: 'alpha', map: first.map },
      { bundleId: 'omega', map: second.map },
    ]);
    const trace = new TraceMap(merged);

    const alphaSource = namespacedSource('alpha', 'index.ts');
    const omegaSource = namespacedSource('omega', 'index.ts');
    const alphaContent = sourceContentFor(trace, alphaSource);
    const omegaContent = sourceContentFor(trace, omegaSource);

    assert.ok(alphaContent.includes('alpha :: index.ts'));
    assert.ok(omegaContent.includes('omega :: index.ts'));
    assert.notEqual(alphaContent, omegaContent);
  });

  it('rejects duplicate bundle ids instead of silently overwriting sources', () => {
    const first = buildBundleMap('dup', 5, 0);
    const second = buildBundleMap('dup', 5, 30);
    assert.throws(
      () =>
        mergeBundleMaps([
          { bundleId: 'dup', map: first.map },
          { bundleId: 'dup', map: second.map },
        ]),
      /Duplicate bundleId/
    );
  });

  it('rejects empty bundle ids', () => {
    const built = buildBundleMap('solo', 5, 0);
    assert.throws(() => mergeBundleMaps([{ bundleId: '', map: built.map }]), /non-empty bundleId/);
  });
});
