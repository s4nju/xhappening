import { hashPassword } from '../lib/auth.js';

const rawArgs = process.argv.slice(2);
const password = rawArgs[0] === '--' ? rawArgs[1] : rawArgs[0];
if (!password) {
  console.error('Usage: npm run hash-password -- "your-strong-password"');
  process.exit(1);
}

const hashed = hashPassword(password);
console.log('Add this to your .env file:');
console.log(`ADMIN_PASSWORD_HASH=${hashed}`);
