import fs from 'node:fs';

const people = JSON.parse(fs.readFileSync(new URL('../data/people.json', import.meta.url), 'utf8'));

export function demoToken(personId) {
  const person = people.find((item) => item.id === personId);
  if (!person?.demo_token) throw new Error(`missing local demo token for ${personId}`);
  return person.demo_token;
}
