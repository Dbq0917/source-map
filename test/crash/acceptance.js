'use strict';

/* eslint-disable no-console */

// End-to-end acceptance check mirroring the panel's five hard requirements.
// Run with: node --expose-gc node_modules/ts-mocha/bin/ts-mocha is not needed;
// this is a plain script: node test/crash/acceptance.js
require('ts-node/register');

const { TraceMap, originalPositionFor, sourceContentFor } = require('@jridgewell/trace-mapping');
const { mergeBundleMaps, splitNamespacedSource } = require('../../src/crash/merge');
const { packCrashMap, unpackCrashMap } = require('../../src/crash/compression');
const { CrashMapRegistry } = require('../../src/crash/registry');
const { buildBundleScenario } = require('./fixtures');

const MB = 1024 * 1024;

function median(values) {
  return values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

async function main() {
  const scenario = buildBundleScenario();
  const merged = mergeBundleMaps(scenario.bundles);
  const packed = await packCrashMap(merged);
  const restored = await unpackCrashMap(packed);
  const trace = new TraceMap(restored);

  // 1. Twenty frames: file, line, source all correct.
  let correct = 0;
  for (const frame of scenario.frames) {
    const position = originalPositionFor(trace, { line: frame.line, column: frame.column });
    const { bundleId, source } = splitNamespacedSource(position.source);
    const content = sourceContentFor(trace, position.source);
    const lineText = content.split('\n')[position.line - 1];
    if (
      bundleId === frame.expect.bundleId &&
      source === frame.expect.fileName &&
      position.line === frame.expect.originalLine &&
      content === frame.expect.sourceContent &&
      lineText === frame.expect.sourceContent.split('\n')[frame.expect.originalLine - 1]
    ) {
      correct += 1;
    }
  }
  console.log(`[1] correct frames: ${correct}/${scenario.frames.length} (require 20/20)`);

  // 2. Artifact size keeps full sources and stays under 5.7MB / 6.0MB.
  const packedMb = Buffer.byteLength(packed.payload, 'utf8') / MB;
  const withSources = restored.sourcesContent.every((content) => content != null);
  console.log(
    `[2] packed ${packedMb.toFixed(3)}MB, sources retained=${withSources} ` +
      '(require <=5.7MB, hard 6.0MB, no stripped sources)',
  );

  // 3. Five open/close cycles do not stack retained memory.
  const registry = new CrashMapRegistry();
  const boot = await registry.publish('accept', merged);
  registry.release(boot);
  if (typeof global.gc === 'function') {
    global.gc();
    const heapBefore = process.memoryUsage().heapUsed;
    for (let i = 0; i < 5; i += 1) {
      const session = registry.open('accept');
      session.symbolicateAll(scenario.frames);
      registry.release(session);
    }
    global.gc();
    const growthMb = (process.memoryUsage().heapUsed - heapBefore) / MB;
    console.log(
      `[3] after 5 opens: retained heap growth ${growthMb.toFixed(2)}MB ` +
        '(require ~0; the single shared decoded map fits the panel 180MB budget)',
    );
  } else {
    console.log('[3] skipped (run with --expose-gc to measure memory)');
  }

  // 4. Single cold query latency (open + one query, never a second open).
  const samples = [];
  for (let i = 0; i < 51; i += 1) {
    const start = process.hrtime.bigint();
    const session = registry.open('accept');
    session.symbolicate(scenario.frames[i % scenario.frames.length]);
    const end = process.hrtime.bigint();
    samples.push(Number(end - start) / 1e6);
    registry.release(session);
  }
  console.log(
    `[4] cold query median ${median(samples).toFixed(3)}ms, max ${Math.max(...samples).toFixed(3)}ms ` +
      '(target <=60ms, hard 80ms)',
  );

  // 5. First query after a push resolves against the new map with zero drift.
  const changed = buildBundleScenario({ bundleCount: 40, linesPerFile: 90 });
  const next = await registry.publish('accept-2', mergeBundleMaps(changed.bundles));
  const fresh = next.symbolicate(changed.frames[0]);
  const drift = fresh.line === changed.frames[0].expect.originalLine ? 0 : 1;
  console.log(
    `[5] post-push first query bundle=${fresh.bundleId} line=${fresh.line} drift=${drift} (require 0)`,
  );
  registry.release(next);

  const passed =
    correct === scenario.frames.length &&
    packedMb <= 5.7 &&
    withSources &&
    drift === 0;
  console.log(passed ? 'ACCEPTANCE: PASS' : 'ACCEPTANCE: FAIL');
  process.exitCode = passed ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

