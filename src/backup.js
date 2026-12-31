/** Export MongoDB collections (and saved lead files) before a schema or index change. */
import fs from 'node:fs';
import path from 'node:path';

export async function backupMongo(registry, outDir) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(outDir, 'backups', stamp);
  fs.mkdirSync(dir, { recursive: true });
  const names = (await registry.db.listCollections().toArray()).map((c) => c.name);
  for (const name of names) {
    const docs = await registry.db.collection(name).find({}).toArray();
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(docs, null, 2), 'utf8');
  }
  // Output files go in a subfolder so output/companies.json cannot overwrite the companies collection dump.
  const filesDir = path.join(dir, 'output-files');
  fs.mkdirSync(filesDir, { recursive: true });
  for (const file of ['companies.json', 'companies.csv', 'companies.txt', 'raw.jsonl']) {
    const src = path.join(outDir, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(filesDir, file));
  }
  fs.writeFileSync(path.join(dir, 'MONGODUMP.txt'), [
    'To take a full Atlas dump as well:',
    'mongodump --uri="%MONGODB_URI%" --db=%MONGODB_DB% --out=./mongo-backup',
    ''
  ].join('\n'));
  return dir;
}

export function backupDatabase() {
  return null;
}
