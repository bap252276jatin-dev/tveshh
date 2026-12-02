'use strict';
/* Keeps the whole competition state in one row of a Postgres table (works with Neon's free plan).
   Without DATABASE_URL the server keeps using the local data.json file. */
function createStore(url) {
  if (!url) return { enabled: false };
  const { Pool } = require('pg');
  const connection = new URL(url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(connection.hostname);
  for (const key of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'ssl']) connection.searchParams.delete(key);
  const pool = new Pool({ connectionString: connection.toString(), ssl: local ? false : { rejectUnauthorized: false }, max: 2, connectionTimeoutMillis: 15000, idleTimeoutMillis: 30000 });
  pool.on('error', () => console.error('Postgres pool connection error.'));
  let ready = null;
  const init = () => {
    if (!ready) {
      ready = pool.query('CREATE TABLE IF NOT EXISTS tvesh_state (id text PRIMARY KEY, data text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())')
        .catch((e) => { ready = null; throw e; });
    }
    return ready;
  };
  return {
    enabled: true,
    async load() {
      await init();
      const r = await pool.query("SELECT data FROM tvesh_state WHERE id = 'main'");
      return r.rows[0] ? r.rows[0].data : null;
    },
    async save(text) {
      await init();
      await pool.query("INSERT INTO tvesh_state (id, data, updated_at) VALUES ('main', $1, now()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()", [text]);
    }
  };
}
module.exports = { createStore };
