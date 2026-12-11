'use strict';

const assert = require('assert');

const { mergeBundleMaps } = require('../../src/crash/merge');
const { CrashMapRegistry } = require('../../src/crash/registry');
const { buildBundleScenario, buildBundleMap } = require('./fixtures');

describe('CrashMapRegistry symbolication and freshness', () => {
  it('symbolicates all 20 frames with correct bundle, line, and source text', async () => {
    const { bundles, frames } = buildBundleScenario();
    const registry = new CrashMapRegistry();
    const session = await registry.publish('2.0.0', mergeBundleMaps(bundles));

    const results = session.symbolicateAll(frames);
    assert.equal(results.length, frames.length);

    results.forEach((result, index) => {
      const expected = frames[index].expect;
      assert.equal(result.bundleId, expected.bundleId, `bundle mismatch at frame ${index}`);
      assert.equal(result.source, expected.fileName, `file mismatch at frame ${index}`);
      assert.equal(result.line, expected.originalLine, `line mismatch at frame ${index}`);
      assert.equal(
        result.sourceContent,
        expected.sourceContent,
        `content mismatch at frame ${index}`
      );
      assert.equal(
        result.sourceLineText,
        expected.sourceContent.split('\n')[expected.originalLine - 1],
        `source line text mismatch at frame ${index}`
      );
      assert.ok(result.sourceContent.includes(expected.bundleId));
    });

    registry.release(session);
  });

  it('serves the freshly pushed map on the very first query without a process restart', async () => {
    const oldBundle = buildBundleMap('app', 40, 0);
    // A new build with different content/line count: same bundle id and file
    // names, but a distinct content hash.
    const changed = buildBundleMap('app', 44, 0);

    const registry = new CrashMapRegistry();
    const oldSession = await registry.publish(
      '3.0.0',
      mergeBundleMaps([{ bundleId: 'app', map: oldBundle.map }])
    );

    // Simulate a new release published while the panel still holds the old one.
    const newSession = await registry.publish(
      '3.1.0',
      mergeBundleMaps([{ bundleId: 'app', map: changed.map }])
    );

    const oldFrame = { line: 41, column: 0 };
    const oldResult = oldSession.symbolicate(oldFrame);
    const newResult = newSession.symbolicate(oldFrame);

    // Old session stays on old content; new session immediately reflects the push.
    assert.ok(oldResult.sourceContent.includes('line 40'));
    assert.notEqual(newResult.sourceContent, oldResult.sourceContent);
    assert.ok(newResult.sourceContent.includes('line 44') || newResult.line !== oldResult.line);
    assert.equal(newSession.version, '3.1.0');
    assert.notEqual(newSession.hash, oldSession.hash);

    registry.release(oldSession);
    registry.release(newSession);
  });

  it('re-opens the same published version through the cache and tracks sessions', async () => {
    const { bundles } = buildBundleScenario({ bundleCount: 4, linesPerFile: 20 });
    const registry = new CrashMapRegistry();
    const published = await registry.publish('4.0.0', mergeBundleMaps(bundles));

    const reopened = registry.open('4.0.0');
    assert.equal(reopened.hash, published.hash);
    assert.equal(registry.stats().openSessions, 2);

    registry.release(reopened);
    assert.equal(registry.stats().openSessions, 1);
    registry.release(published);
    assert.equal(registry.stats().openSessions, 0);
  });

  it('returns a fresh session from the cache when the same map is published twice', async () => {
    const { bundles } = buildBundleScenario({ bundleCount: 3, linesPerFile: 20 });
    const merged = mergeBundleMaps(bundles);
    const registry = new CrashMapRegistry();

    const first = await registry.publish('7.0.0', merged);
    const second = await registry.publish('7.0.0', merged);

    assert.equal(registry.stats().entries, 1);
    assert.equal(registry.stats().openSessions, 2);
    assert.equal(second.hash, first.hash);

    registry.release(first);
    registry.release(second);
    assert.equal(registry.stats().openSessions, 0);
  });

  it('throws when opening an unknown version instead of silently returning a stale map', () => {
    const registry = new CrashMapRegistry();
    assert.throws(() => registry.open('9.9.9'), /No crash map registered/);
  });

  it('picks up a 3-line shifted rebuild immediately, never the old cached lines', async () => {
    // Both releases share the same version label; only the content hash tells
    // them apart. The new build shifts every original line by 3 via extra
    // leading source lines.
    const registry = new CrashMapRegistry();
    const oldBuild = buildBundleMap('shift', 30, 0);
    const oldSession = await registry.publish(
      '6.0.0',
      mergeBundleMaps([{ bundleId: 'shift', map: oldBuild.map }])
    );

    const shiftedMap = JSON.parse(JSON.stringify(oldBuild.map));
    shiftedMap.sourcesContent = shiftedMap.sourcesContent.map(
      (content) => `// padding 1\n// padding 2\n// padding 3\n${content}`
    );
    // Rebuild mappings against the padded sources so original lines move +3.
    const { SourceMapGenerator } = require('../../src/source-map');
    const generator = new SourceMapGenerator({ file: shiftedMap.file });
    shiftedMap.sources.forEach((source, sourceIndex) => {
      generator.setSourceContent(source, shiftedMap.sourcesContent[sourceIndex]);
    });
    require('@jridgewell/trace-mapping').eachMapping(
      new (require('@jridgewell/trace-mapping').TraceMap)(oldBuild.map),
      (mapping) => {
        if (mapping.source == null) return;
        generator.addMapping({
          generated: { line: mapping.generatedLine, column: mapping.generatedColumn },
          source: mapping.source,
          original: { line: mapping.originalLine + 3, column: mapping.originalColumn ?? 0 },
        });
      }
    );

    const newSession = await registry.publish(
      '6.0.0',
      mergeBundleMaps([{ bundleId: 'shift', map: generator.toJSON() }])
    );

    const frame = { line: 10, column: 0 };
    const before = oldSession.symbolicate(frame);
    const after = newSession.symbolicate(frame);

    assert.equal(after.line - before.line, 3, 'expected the +3 line shift on first query');
    assert.notEqual(newSession.hash, oldSession.hash);

    registry.release(oldSession);
    registry.release(newSession);
  });

  it('frees an evicted version and detaches any sessions still pointing at it', async () => {
    const { bundles } = buildBundleScenario({ bundleCount: 3, linesPerFile: 20 });
    const registry = new CrashMapRegistry();
    const session = await registry.publish('5.0.0', mergeBundleMaps(bundles));

    assert.equal(registry.evictVersion('5.0.0'), 1);
    assert.equal(registry.has('5.0.0'), false);
    assert.equal(session.closed, true);
    assert.throws(() => session.symbolicate({ line: 1, column: 0 }), /closed/);
  });
});
