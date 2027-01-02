import { readBlobRange } from './api';

const BLOCK_SIZE = 256 * 1024;
const MAX_CACHE_BYTES = 24 * 1024 * 1024;

/**
 * A File-like remote source for PDF.js and zip.js. It is deliberately not a
 * Blob: range reads are bounded in memory and never become a partial copy in
 * IndexedDB. Only explicit "download to local" uses the full Blob path.
 */
export class RemoteRangeFile {
  readonly remoteRange = true;
  readonly blobId: string;
  readonly size: number;
  readonly name: string;
  readonly type: string;
  private readonly etag?: string;
  private readonly signal?: AbortSignal;
  private readonly cache = new Map<number, Uint8Array>();
  private readonly pending = new Map<number, Promise<Uint8Array>>();
  private cacheBytes = 0;
  private closed = false;

  constructor(blobId: string, size: number, name: string, type: string, options: { etag?: string; signal?: AbortSignal } = {}) {
    this.blobId = blobId;
    this.size = size;
    this.name = name;
    this.type = type;
    this.etag = options.etag;
    this.signal = options.signal;
  }

  private layout(offset: number, length: number): { start: number; end: number } {
    const start = Math.max(0, Math.min(this.size, Math.trunc(offset)));
    const safeLength = Math.max(0, Math.trunc(length));
    return { start, end: Math.max(start, Math.min(this.size, start + safeLength)) };
  }

  private async fetchBlock(index: number): Promise<Uint8Array> {
    const start = index * BLOCK_SIZE;
    const end = Math.min(this.size, start + BLOCK_SIZE);
    const data = await readBlobRange(this.blobId, start, end - 1, this.signal, this.etag);
    if (data.byteLength !== end - start) throw new Error('范围读取长度不一致');
    this.cacheBlock(index, data);
    return data;
  }

  private cacheBlock(index: number, data: Uint8Array): void {
    const existing = this.cache.get(index);
    if (existing) {
      this.cacheBytes -= existing.byteLength;
      this.cache.delete(index);
    }
    this.cache.set(index, data);
    this.cacheBytes += data.byteLength;
    while (this.cacheBytes > MAX_CACHE_BYTES && this.cache.size > 1) {
      const oldest = this.cache.entries().next().value as [number, Uint8Array] | undefined;
      if (!oldest) break;
      this.cache.delete(oldest[0]);
      this.cacheBytes -= oldest[1].byteLength;
    }
  }

  private async block(index: number): Promise<Uint8Array> {
    if (this.closed) throw new DOMException('读取已取消', 'AbortError');
    const cached = this.cache.get(index);
    if (cached) {
      // Refresh LRU order.
      this.cache.delete(index);
      this.cache.set(index, cached);
      return cached;
    }
    const inFlight = this.pending.get(index);
    if (inFlight) return inFlight;
    const request = this.fetchBlock(index).finally(() => this.pending.delete(index));
    this.pending.set(index, request);
    return request;
  }

  /** zip.js reads entry payloads through a ReadableStream whose offset and
   * size are assigned by the library after the stream is created. */
  get readable(): ReadableStream<Uint8Array> {
    let streamRef: ReadableStream<Uint8Array> | null = null;
    const source = {
      chunkOffset: 0,
      pull: async (controller: ReadableStreamDefaultController<Uint8Array>) => {
        if (!streamRef) { controller.close(); return; }
        const target = streamRef as unknown as { offset?: number; size?: number };
        const offset = target.offset ?? 0;
        const size = target.size;
        if (size === undefined || source.chunkOffset >= size) {
          controller.close();
          return;
        }
        const chunkSize = 64 * 1024;
        const length = Math.min(chunkSize, size - source.chunkOffset);
        const chunk = await this.readUint8Array(offset + source.chunkOffset, length);
        if (!chunk.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
        source.chunkOffset += chunk.byteLength;
        if (source.chunkOffset >= size) controller.close();
      },
    };
    const stream = new ReadableStream<Uint8Array>(source);
    streamRef = stream;
    return stream;
  }

  async readUint8Array(offset: number, length: number): Promise<Uint8Array> {
    const { start, end } = this.layout(offset, length);
    if (end <= start) return new Uint8Array(0);
    const out = new Uint8Array(end - start);
    let cursor = start;
    while (cursor < end) {
      const index = Math.floor(cursor / BLOCK_SIZE);
      const blockStart = index * BLOCK_SIZE;
      const data = await this.block(index);
      const from = cursor - blockStart;
      const take = Math.min(end - cursor, blockStart + data.byteLength - cursor);
      out.set(data.subarray(from, from + take), cursor - start);
      cursor += take;
    }
    return out;
  }

  slice(start = 0, end = this.size): RemoteRangeSlice {
    const { start: from, end: to } = this.layout(start, Math.max(0, end - start));
    return new RemoteRangeSlice(this, from, Math.max(from, to));
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    const data = await this.readUint8Array(0, this.size);
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  }

  close(): void {
    this.closed = true;
    this.cache.clear();
    this.cacheBytes = 0;
  }
}

export class RemoteRangeSlice {
  constructor(private readonly file: RemoteRangeFile, readonly start: number, readonly end: number) {}

  get size(): number { return this.end - this.start; }

  async arrayBuffer(): Promise<ArrayBuffer> {
    const data = await this.file.readUint8Array(this.start, this.size);
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  }

  readUint8Array(offset: number, length: number): Promise<Uint8Array> {
    return this.file.readUint8Array(this.start + offset, length);
  }
}

export type BookFileSource = Blob | RemoteRangeFile;
