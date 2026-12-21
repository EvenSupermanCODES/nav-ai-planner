import { config } from './config.js';
import { pool, query } from './db.js';
import { hashPassword } from './auth/password.js';

async function main() {
  if (!config.DEMO_ALICE_PASSWORD || !config.DEMO_BOB_PASSWORD) {
    throw new Error('DEMO_ALICE_PASSWORD and DEMO_BOB_PASSWORD must be set in server/.env');
  }

  const accounts = [
    { username: 'alice', displayName: 'Alice (Demo)', password: config.DEMO_ALICE_PASSWORD },
    { username: 'bob', displayName: 'Bob (Demo)', password: config.DEMO_BOB_PASSWORD },
  ];

  for (const acct of accounts) {
    const pwHash = hashPassword(acct.password);
    await query(
      `INSERT INTO users (username, display_name, password_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (username)
       DO UPDATE SET display_name = EXCLUDED.display_name, password_hash = EXCLUDED.password_hash`,
      [acct.username, acct.displayName, pwHash]
    );
  }

  const res = await query<{ username: string }>('SELECT username FROM users ORDER BY username');
  console.log('Seeded users:', res.rows.map((r) => r.username));
}

main()
  .catch((err) => {
    console.error('Seed failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());