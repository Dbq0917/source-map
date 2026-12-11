'use strict';

const { SourceMapGenerator } = require('../../src/source-map');

const SHARED_FILE_NAMES = ['index.ts', 'app.ts', 'utils.ts', 'store.ts', 'view.tsx', 'api.ts'];

/**
 * Builds deterministic source text for one file inside one bundle. Each line
 * embeds the bundle id and file name, so a wrong-bundle lookup can never match
 * the expected text by accident.
 */
function buildSourceContent(bundleId, fileName, lineCount) {
  const lines = [];
  for (let line = 1; line <= lineCount; line += 1) {
    // Realistic source lines instead of short comments: keeps the fixture
    // close to multi-MB production maps so compression and memory numbers are
    // representative rather than artificially tiny.
    const uniqueToken = `${bundleId}_${fileName}_${line}_${(line * 2654435761) >>> 0}`;
    lines.push(
      `// ${bundleId} :: ${fileName} :: line ${line} ` +
        `const ${uniqueToken} = evaluate(condition_${line}, accumulatedState_${line}, derivedValue_${line}); ` +
        `if (${uniqueToken} && ${uniqueToken}.didResolve()) { return ${uniqueToken}.normalize(); }`
    );
  }
  // A trailing function body gives frames a realistic target line.
  lines.push(
    `export function mark_${bundleId.replace(
      /[^a-z0-9]/gi,
      '_'
    )}_${lineCount}() { return ${lineCount}; }`
  );
  return lines.join('\n');
}

/**
 * Creates one bundle map whose six files share names with every other bundle.
 * Each generated line maps to a unique (file, original line) pair. Bundles in
 * a merged artifact own disjoint generated coordinate ranges, expressed via
 * `generatedLineOffset`.
 */
function buildBundleMap(bundleId, linesPerFile, generatedLineOffset = 0) {
  const generator = new SourceMapGenerator({ file: `${bundleId}.bundle.js` });
  const expected = [];
  let generatedLine = generatedLineOffset + 1;

  SHARED_FILE_NAMES.forEach((fileName, fileIndex) => {
    const sourceContent = buildSourceContent(bundleId, fileName, linesPerFile);
    generator.setSourceContent(fileName, sourceContent);

    for (let originalLine = 1; originalLine <= linesPerFile; originalLine += 1) {
      generator.addMapping({
        generated: { line: generatedLine, column: 0 },
        source: fileName,
        original: { line: originalLine, column: 0 },
        name: `fn_${fileIndex}_${originalLine}`,
      });
      expected.push({
        bundleId,
        fileName,
        generatedLine,
        originalLine,
        sourceContent,
      });
      generatedLine += 1;
    }
  });

  return { bundleId, map: generator.toJSON(), expected };
}

/**
 * Builds the full 40-bundle scenario. `frames` are 20 frames spread across
 * bundles, each carrying the exact file/line/source text that a correct
 * symbolication must return.
 */
function buildBundleScenario(options = {}) {
  const bundleCount = options.bundleCount || 40;
  const linesPerFile = options.linesPerFile || 86;
  const frameCount = options.frameCount || 20;
  const bundles = [];
  const allExpectations = [];

  for (let index = 0; index < bundleCount; index += 1) {
    const bundleId = `bundle_${String(index).padStart(2, '0')}`;
    const generatedLineOffset = index * linesPerFile * SHARED_FILE_NAMES.length;
    const built = buildBundleMap(bundleId, linesPerFile, generatedLineOffset);
    bundles.push({ bundleId, map: built.map });
    allExpectations.push(...built.expected);
  }

  // Deterministically spread frames across the whole bundle/file space instead
  // of clustering on the first or last bundle.
  const frames = [];
  const stride = Math.max(1, Math.floor(allExpectations.length / frameCount));
  for (let index = 0; index < frameCount; index += 1) {
    const expectation = allExpectations[(index * stride) % allExpectations.length];
    frames.push({
      line: expectation.generatedLine,
      column: 0,
      expect: expectation,
    });
  }

  return { bundles, frames, fileNames: SHARED_FILE_NAMES.slice() };
}

module.exports = {
  SHARED_FILE_NAMES,
  buildSourceContent,
  buildBundleMap,
  buildBundleScenario,
};
