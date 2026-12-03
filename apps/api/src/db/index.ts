import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { config } from '../config.js';
import * as schema from './schema.js';

const { Pool } = pg;

// Neon/PgBouncer-safe Pool configuration:
// Uses client-side query_timeout (never startup `options: '-c statement_timeout=...'`
// which PgBouncer transaction poolers reject). Server-side `SET LOCAL statement_timeout`
// is applied inside explicit db.transaction() blocks.
export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 15,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  query_timeout: 15_000,
});

export const db = drizzle(pool, { schema });

export type Database = typeof db;
