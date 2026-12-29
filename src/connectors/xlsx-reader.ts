import { inflateRawSync } from 'node:zlib';

/** A small file can unpack to gigabytes, so each part has a limit. */
const MAX_PART_BYTES = 50 * 1024 * 1024;
const DEFLATE = 8;
const END_BYTES = 22;
const MAX_COLUMNS = 200;

const damaged = () => new Error('This Excel file could not be read. Export it again, or choose CSV.');

/** Reads single files of a ZIP archive by its directory at the end. */
function openZip(zip: Buffer): (path: string) => Buffer | null {
    let end = zip.length - END_BYTES;
    while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end -= 1;
    if (end < 0) throw damaged();

    const files = new Map<string, { method: number; size: number; offset: number }>();
    let at = zip.readUInt32LE(end + 16);
    for (let left = zip.readUInt16LE(end + 10); left > 0; left -= 1) {
        if (zip.readUInt32LE(at) !== 0x02014b50) throw damaged();
        const nameEnd = at + 46 + zip.readUInt16LE(at + 28);
        files.set(zip.toString('utf8', at + 46, nameEnd), { method: zip.readUInt16LE(at + 10), size: zip.readUInt32LE(at + 20), offset: zip.readUInt32LE(at + 42) });
        at = nameEnd + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    }

    return (path) => {
        const file = files.get(path);
        if (!file) return null;
        const start = file.offset + 30 + zip.readUInt16LE(file.offset + 26) + zip.readUInt16LE(file.offset + 28);
        const data = zip.subarray(start, start + file.size);
        return file.method === DEFLATE ? inflateRawSync(data, { maxOutputLength: MAX_PART_BYTES }) : data;
    };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(text: string): string {
    return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w+));/gi, (whole, dec, hex, name) => {
        if (name) return ENTITIES[name] ?? whole;
        const code = dec ? Number(dec) : Number.parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
}

/** Tags may carry a prefix, as in <x:row>. */
const readXml = (data: Buffer) => data.toString('utf8').replace(/<(\/?)[\w-]+:/g, '<$1');
/** The parts between an opening tag and the next one. */
const blocks = (xml: string, tag: string) => xml.split(new RegExp(`<${tag}(?=[\\s>/])`)).slice(1);
const textOf = (xml: string) => blocks(xml, 't').map((t) => (/^[^>]*\/>/.test(t) ? '' : decode(t.slice(t.indexOf('>') + 1).split('</t>')[0]))).join('');

function columnOf(cell: string): number | null {
    const letters = /^[^>]*?\sr="([A-Z]{1,3})\d+"/.exec(cell)?.[1];
    return letters ? Array.from(letters).reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 : null;
}

/** The rows of the first sheet as text. Dates stay the day numbers Excel stores. */
export function readXlsxRows(file: Buffer): string[][] {
    try {
        const read = openZip(file);
        const sheet = read('xl/worksheets/sheet1.xml');
        if (!sheet) throw damaged();
        const strings = read('xl/sharedStrings.xml');
        const shared = strings ? blocks(readXml(strings), 'si').map(textOf) : [];

        return blocks(readXml(sheet), 'row').map((row) => {
            const cells: string[] = [];
            for (const cell of blocks(row, 'c')) {
                const column = columnOf(cell) ?? cells.length;
                if (column >= MAX_COLUMNS) continue;
                const type = /^[^>]*?\st="(\w+)"/.exec(cell)?.[1];
                const value = decode(/<v>([^<]*)<\/v>/.exec(cell)?.[1] ?? '');
                while (cells.length < column) cells.push('');
                cells[column] = type === 's' ? (shared[Number(value)] ?? '') : type === 'inlineStr' ? textOf(cell) : value;
            }
            return cells;
        });
    } catch {
        throw damaged();
    }
}
