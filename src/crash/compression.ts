import { hashString } from './hash';
import type { MergedCrashMap } from './types';

declare const CompressionStream:
  | { new (format: string): TransformStream<Uint8Array, Uint8Array> }
  | undefined;
declare const DecompressionStream:
  | { new (format: string): TransformStream<Uint8Array, Uint8Array> }
  | undefined;
declare function require(name: string): any;

const ALGORITHM = 'deflate-raw';

function toUint8Array(input: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(input);
  }
  // Node fallback (TextEncoder is effectively universal on supported runtimes).
  const buffer = Buffer.from(input, 'utf8');
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function toText(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(bytes).toString('utf8');
}

async function pump(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }

  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream !== 'undefined') {
    const stream = (new Blob([bytes]).stream() as any).pipeThrough(
      new CompressionStream(ALGORITHM),
    ) as ReadableStream<Uint8Array>;
    return pump(stream);
  }

  // Node's zlib when no CompressionStream is available.
  const zlib = require('zlib');
  return new Promise<Uint8Array>((resolve, reject) => {
    zlib.deflateRaw(bytes, (error: Error | null, result: Buffer) => {
      if (error) reject(error);
      else resolve(new Uint8Array(result.buffer, result.byteOffset, result.byteLength));
    });
  });
}

export async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'undefined') {
    const stream = (new Blob([bytes]).stream() as any).pipeThrough(
      new DecompressionStream(ALGORITHM),
    ) as ReadableStream<Uint8Array>;
    return pump(stream);
  }

  const zlib = require('zlib');
  return new Promise<Uint8Array>((resolve, reject) => {
    zlib.inflateRaw(bytes, (error: Error | null, result: Buffer) => {
      if (error) reject(error);
      else resolve(new Uint8Array(result.buffer, result.byteOffset, result.byteLength));
    });
  });
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  // Chunk to avoid call-stack limits on large payloads.
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): Uint8Array {
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const output = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    output[i] = binary.charCodeAt(i);
  }
  return output;
}

/**
 * On-the-wire artifact. The payload keeps decoded mappings (so consumers skip
 * VLQ decoding on the cold path) and every source's full content. Identical
 * source contents across bundles are stored once and referenced by index,
 * which is where most of the size win comes from without dropping sources.
 */
export interface PackedCrashMap {
  format: 'crash-source-map';
  /** Hash of the uncompressed merged map; used to reject stale/corrupt data. */
  hash: string;
  algorithm: typeof ALGORITHM;
  payload: string;
  /** Uncompressed byte size of the payload JSON. */
  rawSize: number;
}

interface WirePayload {
  file?: string | null;
  names: string[];
  sources: string[];
  sourceBundles: string[];
  bundleIds: string[];
  mappings: unknown[][];
  /** Deduplicated source contents; null entries mean "no content provided". */
  contents: (string | null)[];
  /** Index into `contents` for each source; -1 represents null content. */
  contentIndex: number[];
}

export async function packCrashMap(merged: MergedCrashMap): Promise<PackedCrashMap> {
  const contents: (string | null)[] = [];
  const contentToIndex = new Map<string, number>();
  const contentIndex: number[] = [];

  for (const content of merged.sourcesContent) {
    if (content == null) {
      contentIndex.push(-1);
      continue;
    }
    let index = contentToIndex.get(content);
    if (index == null) {
      index = contents.length;
      contents.push(content);
      contentToIndex.set(content, index);
    }
    contentIndex.push(index);
  }

  const wire: WirePayload = {
    file: merged.file,
    names: merged.names,
    sources: merged.sources,
    sourceBundles: merged.sourceBundles,
    bundleIds: merged.bundleIds,
    mappings: merged.mappings,
    contents,
    contentIndex,
  };

  const json = JSON.stringify(wire);
  const rawBytes = toUint8Array(json);
  const compressed = await deflateRaw(rawBytes);

  return {
    format: 'crash-source-map',
    hash: hashString(json),
    algorithm: ALGORITHM,
    payload: toBase64Url(compressed),
    rawSize: rawBytes.byteLength,
  };
}

export async function unpackCrashMap(packed: PackedCrashMap): Promise<MergedCrashMap> {
  if (packed.format !== 'crash-source-map') {
    throw new Error('Unrecognized crash source map artifact.');
  }
  if (packed.algorithm !== ALGORITHM) {
    throw new Error(`Unsupported compression algorithm "${packed.algorithm}".`);
  }

  const compressed = fromBase64Url(packed.payload);
  const rawBytes = await inflateRaw(compressed);
  const json = toText(rawBytes);

  if (hashString(json) !== packed.hash) {
    throw new Error('Crash source map hash mismatch; refusing a stale or corrupt artifact.');
  }

  const wire = JSON.parse(json) as WirePayload;
  const sourcesContent = wire.contentIndex.map((index) =>
    index === -1 ? null : wire.contents[index] ?? null,
  );

  return {
    version: 3,
    file: wire.file,
    names: wire.names,
    sources: wire.sources,
    sourcesContent,
    mappings: wire.mappings,
    sourceBundles: wire.sourceBundles,
    bundleIds: wire.bundleIds,
  };
}
