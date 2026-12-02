import { loadPeople } from './auth.mjs';
import { initTokens, issueToken, listTokens, revokeToken, listAudit } from './tokens.mjs';

const people = loadPeople();
initTokens(people);

const [command, ...rest] = process.argv.slice(2);
const args = {};
for (let i = 0; i < rest.length; i += 1) {
  if (rest[i].startsWith('--')) args[rest[i].slice(2)] = rest[++i];
}

if (command === 'issue') {
  const person = people.find((item) => item.id === args.person);
  if (!person) {
    console.error(`unknown person: ${args.person}`);
    process.exit(2);
    }
  const scopes = args.scopes ? args.scopes.split(',').map((item) => item.trim()).filter(Boolean) : person.scopes;
  const issued = issueToken(person.id, args.label ?? 'cli token', scopes, Number(args.ttl ?? 30));
  console.log(JSON.stringify(issued, null, 2));
} else if (command === 'revoke') {
  if (!args.id) {
    console.error('usage: node src/token.mjs revoke --id <token-id>');
    process.exit(2);
  }
  console.log(JSON.stringify(revokeToken(args.id), null, 2));
} else if (command === 'list') {
  console.log(JSON.stringify(listTokens(), null, 2));
} else if (command === 'audit') {
  console.log(JSON.stringify(listAudit(Number(args.limit ?? 50)), null, 2));
} else {
  console.error('usage: node src/token.mjs issue|revoke|list|audit ...');
  process.exit(2);
}
