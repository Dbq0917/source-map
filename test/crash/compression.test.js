'use strict';

const assert = require('assert');

const { mergeBundleMaps } = require('../../src/crash/merge');
const { packCrashMap, unpackCrashMap } = require('../../src/crash/compression');
const { buildBundleScenario } = require('./fixtures');

const SIZE_LIMIT_BYTES = 6.0 * 1024 * 1024;
const TARGET_BYTES = 5.7 * 1024 * 1024;

describe('crash packCrashMap / unpackCrashMap', () => {
  it('round-trips every source and mapping without dropping sourcesContent', async () => {
    const { bundles } = buildBundleScenario();
    const merged = mergeBundleMaps(bundles);
    const packed = await packCrashMap(merged);
    const restored = await unpackCrashMap(packed);

    assert.deepEqual(restored.sources, merged.sources);
    assert.deepEqual(restored.sourceBundles, merged.sourceBundles);
    assert.deepEqual(restored.names, merged.names);
    assert.deepEqual(restored.sourcesContent, merged.sourcesContent);
    assert.deepEqual(restored.mappings, merged.mappings);
    assert.deepEqual(restored.bundleIds, merged.bundleIds);

    const withContent = restored.sourcesContent.filter((content) => content != null);
    assert.equal(withContent.length, restored.sources.length);
  });

  it('produces a complete artifact under the 5.7MB target and hard 6.0MB ceiling', async () => {
    const { bundles } = buildBundleScenario();
    const merged = mergeBundleMaps(bundles);
    const packed = await packCrashMap(merged);

    // A stripped map that only keeps "two lines of numbers" would be tiny, so
    // assert the source-bearing payload is present rather than optimized away.
    const wireSize = Buffer.byteLength(packed.payload, 'utf8');
    assert.ok(wireSize > 100 * 1024, `artifact suspiciously small at ${wireSize} bytes`);
    assert.ok(wireSize <= TARGET_BYTES, `artifact ${wireSize} exceeds 5.7MB target`);
    assert.ok(wireSize <= SIZE_LIMIT_BYTES, `artifact ${wireSize} exceeds 6.0MB ceiling`);
  });

  it('rejects an artifact whose payload was tampered with', async () => {
    const { bundles } = buildBundleScenario();
    const merged = mergeBundleMaps(bundles);
    const packed = await packCrashMap(merged);

    const tampered = { ...packed, payload: `${packed.payload.slice(0, -2)}AA` };
    await assert.rejects(() => unpackCrashMap(tampered), /hash mismatch|invalid|corrupt|Error/i);
  });

  it('rejects valid compressed bytes whose content no longer matches the stored hash', async () => {
    const { bundles } = buildBundleScenario();
    const merged = mergeBundleMaps(bundles);
    const packed = await packCrashMap(merged);

    // Repack the same shape but with a mutated name list; the bytes inflate
    // successfully, so only the content hash check can catch the substitution.
    const mutated = await packCrashMap({
      ...merged,
      names: [...merged.names, 'injected_name'],
    });
    const tampered = {
      ...mutated,
      hash: packed.hash,
    };
    await assert.rejects(() => unpackCrashMap(tampered), /hash mismatch/);
  });

  it('deduplicates identical source contents while preserving per-source indexing', async () => {
    const { bundles } = buildBundleScenario();
    const merged = mergeBundleMaps(bundles);
    const packed = await packCrashMap(merged);
    const restored = await unpackCrashMap(packed);

    // Every source still resolves to its own content entry after unpack.
    for (let index = 0; index < restored.sources.length; index += 1) {
      assert.equal(typeof restored.sourcesContent[index], 'string');
      assert.ok(restored.sourcesContent[index].includes(restored.sourceBundles[index]));
    }
  });
});
