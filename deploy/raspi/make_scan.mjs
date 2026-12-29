// Turns the first page of a PDF into a PDF with four large pictures and no
// text, the way a phone saves a scan. For the smoke test.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const [source, target] = process.argv.slice(2);
const PAGES = 4;
execFileSync('pdftoppm', ['-f', '1', '-l', '1', '-singlefile', '-scale-to', '2652', source, '/tmp/scan-page']);
const ppm = readFileSync('/tmp/scan-page.ppm');
const [header, width, height] = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.toString('latin1', 0, 64));
// A photo of paper is never one even colour, and that is what makes it slow to compress.
for (let i = header.length; i < ppm.length; i += 1) ppm[i] = Math.max(0, ppm[i] - Math.floor(Math.random() * 16));
// Phones store photos of paper almost uncompressed.
const picture = deflateSync(ppm.subarray(header.length), { level: 0 });

const parts = [];
const offsets = [];
const write = (...data) => parts.push(...data.map((d) => Buffer.from(d)));
const size = () => parts.reduce((sum, p) => sum + p.length, 0);
const object = (no, dictionary, stream) => {
    offsets[no] = size();
    write(`${no} 0 obj\n${dictionary}\n`);
    if (stream) write('stream\n', stream, '\nendstream\n');
    write('endobj\n');
};

write('%PDF-1.3\n');
const pages = Array.from({ length: PAGES }, (_, i) => 3 + i * 3);
object(1, '<< /Type /Catalog /Pages 2 0 R >>');
object(2, `<< /Type /Pages /Count ${PAGES} /Kids [${pages.map((no) => `${no} 0 R`).join(' ')}] >>`);
for (const no of pages) {
    const draw = `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`;
    object(no, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${no + 1} 0 R /Resources << /XObject << /Im0 ${no + 2} 0 R >> >> >>`);
    object(no + 1, `<< /Length ${draw.length} >>`, draw);
    object(no + 2, `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${picture.length} >>`, picture);
}
const table = size();
write(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`, ...offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`));
write(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`);
writeFileSync(target, Buffer.concat(parts));
