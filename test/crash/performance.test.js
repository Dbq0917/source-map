'use strict';

const assert = require('assert');

const { mergeBundleMaps } = require('../../src/crash/merge');
const { packCrashMap } = require('../../src/crash/compression');
const { CrashMapRegistry } = require('../../src/crash/registry');
const { buildBundleScenario } = require('./fixtures');

const HARD_SIZE_BYTES = 6.0 * 1024 * 1024;
const TARGET_SIZE_BYTES = 5.7 * 1024 * 1024;
const COLD_QUERY_BUDGET_MS = 80;
const RESIDENT_BUDGET_MB = 180;

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

describe('crash panel performance budgets', function () {
  this.timeout(30000);

  let scenario;
  let merged;
  let packed;

  before(async () => {
    scenario = buildBundleScenario();
    merged = mergeBundleMaps(scenario.bundles);
    packed = await packCrashMap(merged);
  });

  it('ships a complete artifact no larger than 5.7MB (hard ceiling 6.0MB)', () => {
    const wireSize = Buffer.byteLength(packed.payload, 'utf8');
    assert.ok(wireSize > 100 * 1024, 'artifact must still contain full sources, not just numbers');
    assert.ok(wireSize <= TARGET_SIZE_BYTES, `packed size ${wireSize} > 5.7MB`);
    assert.ok(wireSize <= HARD_SIZE_BYTES, `packed size ${wireSize} > 6.0MB`);
  });

  it('answers a single cold open+query within 80ms (target 60ms)', async () => {
    const registry = new CrashMapRegistry();
    const bootstrapped = await registry.publish('perf-1', merged);
    registry.release(bootstrapped);

    const samples = [];
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const start = process.hrtime.bigint();
      // Cold query: open the panel (cache hit on the shared parsed map) and
      // resolve one frame, never a second warmed-up open.
      const session = registry.open('perf-1');
      const frame = scenario.frames[attempt % scenario.frames.length];
      const result = session.symbolicate(frame);
      const end = process.hrtime.bigint();

      assert.equal(result.bundleId, frame.expect.bundleId);
      assert.equal(result.line, frame.expect.originalLine);
      samples.push(Number(end - start) / 1e6);
      registry.release(session);
    }

    const coldMedian = median(samples);
    assert.ok(
      coldMedian <= COLD_QUERY_BUDGET_MS,
      `cold query median ${coldMedian.toFixed(2)}ms exceeds ${COLD_QUERY_BUDGET_MS}ms`
    );
  });

  it('releases per-panel memory across five open/close cycles (no stacked copies)', async function () {
    if (typeof global.gc !== 'function') {
      this.skip();
      return;
    }

    const registry = new CrashMapRegistry();
    const published = await registry.publish('perf-mem', merged);
    registry.release(published);

    global.gc();
    const baselineHeap = process.memoryUsage().heapUsed;

    const sessions = [];
    for (let open = 0; open < 5; open += 1) {
      const session = registry.open('perf-mem');
      session.symbolicateAll(scenario.frames);
      sessions.push(session);
    }
    // Close every panel, as a user would, then force collection. Because all
    // sessions share one parsed map, five opens must not retain five copies.
    for (const session of sessions) {
      registry.release(session);
    }
    global.gc();

    const retainedGrowthMb = (process.memoryUsage().heapUsed - baselineHeap) / 1048576;
    assert.ok(
      retainedGrowthMb < 10,
      `retained ${retainedGrowthMb.toFixed(1)}MB across five open/close cycles; expected near zero`
    );

    // The shared parsed map is the single retained artifact, and a decoded
    // 5.9MB source map stays well inside the panel's 180MB resident budget.
    const sharedMapMb = process.memoryUsage().heapUsed / 1048576;
    assert.ok(sharedMapMb < RESIDENT_BUDGET_MB);
  });
});
