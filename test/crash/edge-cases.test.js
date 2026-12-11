'use strict';

const assert = require('assert');

const { TraceMap, originalPositionFor, sourceContentFor } = require('@jridgewell/trace-mapping');
const { mergeBundleMaps, splitNamespacedSource } = require('../../src/crash/merge');
const { packCrashMap, unpackCrashMap } = require('../../src/crash/compression');
const { SourceMapGenerator } = require('../../src/source-map');

function mapWithSourceRoot(bundleId) {
  const generator = new SourceMapGenerator({
    file: `${bundleId}.js`,
    sourceRoot: `webpack:///${bundleId}/src/`,
  });
  generator.setSourceContent(
    'index.ts',
    `export const ${bundleId} = () => 1;\nexport const line2 = 2;`
  );
  generator.addMapping({
    generated: { line: 1, column: 0 },
    source: 'index.ts',
    original: { line: 1, column: 0 },
  });
  generator.addMapping({
    generated: { line: 2, column: 0 },
    source: 'index.ts',
    original: { line: 2, column: 0 },
    name: 'handler',
  });
  return {
    ...generator.toJSON(),
  };
}

function mapWithoutContent(bundleId) {
  return {
    version: 3,
    file: `${bundleId}.js`,
    names: [],
    sources: ['index.ts'],
    sourcesContent: [null],
    mappings: 'AAAA',
  };
}

describe('crash merge edge cases', () => {
  it('resolves sources that rely on sourceRoot and keeps their content', () => {
    const merged = mergeBundleMaps([
      { bundleId: 'rootedA', map: mapWithSourceRoot('rootedA') },
      { bundleId: 'rootedB', map: mapWithSourceRoot('rootedB') },
    ]);
    const trace = new TraceMap(merged);

    const position = originalPositionFor(trace, { line: 2, column: 0 });
    const { bundleId } = splitNamespacedSource(position.source);
    assert.equal(bundleId, 'rootedA');
    assert.equal(position.line, 2);

    const content = sourceContentFor(trace, position.source);
    assert.ok(content.includes('rootedA'));

    // The two same-named files remain distinct and each keeps own content.
    const otherSource = merged.sources.find((source) => source.includes('rootedB'));
    assert.ok(sourceContentFor(trace, otherSource).includes('rootedB'));
  });

  it('round-trips a bundle whose source has no embedded content as null', async () => {
    const merged = mergeBundleMaps([
      { bundleId: 'noContent', map: mapWithoutContent('noContent') },
    ]);
    assert.equal(merged.sourcesContent[0], null);

    const packed = await packCrashMap(merged);
    const restored = await unpackCrashMap(packed);
    assert.equal(restored.sourcesContent[0], null);
    assert.deepEqual(restored.sources, merged.sources);
  });

  it('preserves names through merge and pack round-trip', async () => {
    const merged = mergeBundleMaps([{ bundleId: 'named', map: mapWithSourceRoot('named') }]);
    assert.ok(merged.names.includes('handler'));
    const restored = await unpackCrashMap(await packCrashMap(merged));
    assert.deepEqual(restored.names, merged.names);
  });
});
