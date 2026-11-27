// Open a database backup made by api/_lib/backup.js.
//
//   node scripts/decrypt-backup.mjs <file.json.gz.enc> "<backup key>" [out.json]
//
// The file comes from Cloudflare R2 (bucket of the app, folder backups/db/).
// The key is the BACKUP_ENCRYPTION_KEY that was saved when the backup was
// set up. Output: one JSON with { taken_at, schema, tables: { name: [rows] } }.

import { readFileSync, writeFileSync } from 'node:fs';
import { createDecipheriv, createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const [file, passphrase, out] = process.argv.slice(2);
if (!file || !passphrase) {
  console.error('Usage: node scripts/decrypt-backup.mjs <file.json.gz.enc> "<backup key>" [out.json]');
  process.exit(1);
}
const buf = readFileSync(file);
if (buf.subarray(0, 5).toString() !== 'OMBK1') {
  console.error('Not an Omega backup file.');
  process.exit(1);
}
const key = createHash('sha256').update(passphrase, 'utf8').digest();
const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(5, 17));
decipher.setAuthTag(buf.subarray(17, 33));
let json;
try {
  json = gunzipSync(Buffer.concat([decipher.update(buf.subarray(33)), decipher.final()]));
} catch {
  console.error('Wrong key (or the file is damaged).');
  process.exit(1);
}
const target = out || file.replace(/\.json\.gz\.enc$/, '') + '.json';
writeFileSync(target, json);
const data = JSON.parse(json);
console.log(`Backup from ${data.taken_at} → ${target}`);
for (const [t, rows] of Object.entries(data.tables)) console.log(`  ${t}: ${rows.length} rows`);
