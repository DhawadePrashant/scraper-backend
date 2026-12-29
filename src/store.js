import fs from 'node:fs';
import path from 'node:path';

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function writeCSV(file, rows, columns) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const head = columns.join(',');
  const body = rows.map((r) => columns.map((c) => csvCell(r[c])).join(',')).join('\n');
  fs.writeFileSync(file, '\ufeff' + head + '\n' + body + '\n', 'utf8');   // BOM => Excel-safe
}

export function writeJSON(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

export function writeTXT(file, names) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, names.join('\n') + '\n', 'utf8');
}

/** Append-only raw log, so a crashed long run still leaves usable data. */
export class RawLog {
  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.stream = fs.createWriteStream(file, { flags: 'a' });
  }
  write(row) { this.stream.write(JSON.stringify(row) + '\n'); }
  close() { return new Promise((r) => this.stream.end(r)); }
}

export function readRawLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}
