import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipEntry {
    path: string;
    data: Buffer;
}

const MAX_ENTRIES = 0xffff;
const MAX_ARCHIVE_BYTES = 0xffffffff;
const UTF8_NAMES = 0x0800;
const DEFLATE = 8;
const VERSION = 20;
// 1980-01-01, the earliest date ZIP can store. A fixed timestamp keeps the
// archive byte-identical when the same year is exported twice.
const FIXED_DOS_DATE = 0x0021;

/** Builds a ZIP archive in memory (no ZIP64, so under 65,536 files and 4 GB). */
export function createZip(entries: readonly ZipEntry[]): Buffer {
    if (entries.length > MAX_ENTRIES) {
        throw new Error(`Too many files for one ZIP archive: ${entries.length}`);
    }

    const seen = new Set<string>();
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        if (entry.path.startsWith('/') || entry.path.includes('\\') || entry.path.split('/').includes('..')) {
            throw new Error(`Unsafe path in ZIP archive: ${entry.path}`);
        }
        if (seen.has(entry.path)) {
            throw new Error(`Duplicate path in ZIP archive: ${entry.path}`);
        }
        seen.add(entry.path);

        const name = Buffer.from(entry.path, 'utf8');
        const compressed = deflateRawSync(entry.data);

        // These 26 bytes are the same in the local and the central header.
        const shared = Buffer.alloc(26);
        shared.writeUInt16LE(VERSION, 0);
        shared.writeUInt16LE(UTF8_NAMES, 2);
        shared.writeUInt16LE(DEFLATE, 4);
        shared.writeUInt16LE(0, 6);
        shared.writeUInt16LE(FIXED_DOS_DATE, 8);
        shared.writeUInt32LE(crc32(entry.data), 10);
        shared.writeUInt32LE(compressed.length, 14);
        shared.writeUInt32LE(entry.data.length, 18);
        shared.writeUInt16LE(name.length, 22);

        localParts.push(Buffer.from('PK\x03\x04', 'latin1'), shared, name, compressed);

        const centralTail = Buffer.alloc(14);
        centralTail.writeUInt32LE(offset, 10);
        centralParts.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), shared, centralTail, name);

        offset += 4 + shared.length + name.length + compressed.length;
        if (offset > MAX_ARCHIVE_BYTES) {
            throw new Error('Export exceeds the 4 GB ZIP limit');
        }
    }

    const central = Buffer.concat(centralParts);
    const end = Buffer.alloc(22);
    end.write('PK\x05\x06', 0, 'latin1');
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(central.length, 12);
    end.writeUInt32LE(offset, 16);

    return Buffer.concat([...localParts, central, end]);
}
