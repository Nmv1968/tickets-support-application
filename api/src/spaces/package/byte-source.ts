import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

/** How many bytes of a source are read at once. The encrypted package is sealed in pieces of this size too (package-cipher.ts). */
export const PIECE = 64 * 1024;

/**
 * The bytes of a ZIP, wherever they come from: a plain file, or an encrypted one that is opened as it is
 * read. A ZIP is read from its end and then here and there, so this answers any range, and keeps the last
 * piece: the list of the entries is read a few bytes at a time.
 */
export abstract class ByteSource {
  abstract readonly size: number;
  private last: { index: number; piece: Promise<Buffer> } | null = null;

  /** The piece number `index`: `PIECE` bytes from `index * PIECE`, fewer in the last one. */
  protected abstract load(index: number): Promise<Buffer>;

  abstract close(): Promise<void>;

  /** The bytes from `start` up to `end`, without it, a piece at a time. */
  async *range(start: number, end: number): AsyncGenerator<Buffer> {
    if (start < 0 || end > this.size || start > end) throw new Error(`The source has no bytes ${start} to ${end}.`);
    for (let at = start; at < end; ) {
      const index = Math.floor(at / PIECE);
      const piece = await this.piece(index);
      const from = at - index * PIECE;
      const part = piece.subarray(from, Math.min(piece.length, from + end - at));
      if (!part.length) throw new Error('The file changed while it was read.');
      yield part;
      at += part.length;
    }
  }

  async read(start: number, end: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of this.range(start, end)) parts.push(part);
    return Buffer.concat(parts);
  }

  private piece(index: number): Promise<Buffer> {
    if (this.last?.index !== index) this.last = { index, piece: this.load(index) };
    return this.last.piece;
  }
}

/** A file as it is. It stays open until `close`: whatever happens to its name meanwhile, the bytes are of the same file. */
export class FileSource extends ByteSource {
  private constructor(
    private readonly file: FileHandle,
    readonly size: number,
  ) {
    super();
  }

  static async open(path: string): Promise<FileSource> {
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat();
      return new FileSource(file, size);
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  protected load(index: number): Promise<Buffer> {
    return this.at(index * PIECE, PIECE);
  }

  /** Up to `length` bytes from `position`: fewer only at the end of the file. */
  async at(position: number, length: number): Promise<Buffer> {
    const buffer = Buffer.allocUnsafe(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await this.file.read(buffer, filled, length - filled, position + filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    return buffer.subarray(0, filled);
  }

  close(): Promise<void> {
    return this.file.close();
  }
}
