import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './paths.mjs';

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function loadPeople() {
  const file = path.join(DATA_DIR, 'people.json');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  return rows.map((row) => ({
    ...row,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
  }));
}
