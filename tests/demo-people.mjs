import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../src/paths.mjs';

const people = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'people.json'), 'utf8'));

export function demoToken(personId) {
  const person = people.find((item) => item.id === personId);
  if (!person?.demo_token) throw new Error(`missing local demo token for ${personId}`);
  return person.demo_token;
}
