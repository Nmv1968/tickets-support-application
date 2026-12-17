import { crc32 } from 'node:zlib';

// The .zip files of the tests of an import, the bad ones among them: what no library would write, as a name
// that leaves its folder or a link, is what they are for.

export interface ZipEntry {
  name: string;
  content: Buffer;
  /** Of Unix, with the type of the file. */
  mode?: number;
}

/** The mode of a symbolic link. */
export const LINK = 0o120777;

/** A ZIP of `entries`, in their order and without compressing them, in pieces: `writeFile` takes them one by one. */
export function zipParts(entries: readonly ZipEntry[]): Buffer[] {
  const files: Buffer[] = [];
  const list: Buffer[] = [];
  let at = 0;
  for (const { name, content, mode = 0o100644 } of entries) {
    const path = Buffer.from(name, 'utf8');
    // What the header of the file and its line in the list share: version, flags (names in UTF-8), stored, date, crc, sizes and name.
    const facts = Buffer.alloc(26);
    facts.writeUInt16LE(20, 0);
    facts.writeUInt16LE(0x0800, 2);
    facts.writeUInt16LE((46 << 9) | (12 << 5) | 1, 8);
    facts.writeUInt32LE(crc32(content), 10);
    facts.writeUInt32LE(content.length, 14);
    facts.writeUInt32LE(content.length, 18);
    facts.writeUInt16LE(path.length, 22);
    const line = Buffer.alloc(46);
    line.write('PK\x01\x02', 'latin1');
    // Made on Unix, so that its mode counts.
    line.writeUInt16LE((3 << 8) | 20, 4);
    facts.copy(line, 6);
    line.writeUInt32LE((mode << 16) >>> 0, 38);
    line.writeUInt32LE(at, 42);
    files.push(Buffer.from('PK\x03\x04', 'latin1'), facts, path, content);
    list.push(line, path);
    at += 4 + facts.length + path.length + content.length;
  }
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(
    list.reduce((total, { length }) => total + length, 0),
    12,
  );
  end.writeUInt32LE(at, 16);
  return [...files, ...list, end];
}

export const zipOf = (entries: readonly ZipEntry[]): Buffer => Buffer.concat(zipParts(entries));
