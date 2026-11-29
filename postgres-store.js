'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { Pool } = require('pg');

// All database operations are asynchronous. Never wait on PostgreSQL with
// Atomics.wait or a synchronous child process in the HTTP server.
function createPostgresStore(options = {}) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL,
    max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000,
    statement_timeout: 15000, lock_timeout: 3000, ...options });
  const scope = new AsyncLocalStorage();
  const query = (sql, params = []) => (scope.getStore() || pool).query(sql, params);
  return {
    query,
    async all(sql, params) { return (await query(sql, params)).rows; },
    async get(sql, params) { return (await query(sql, params)).rows[0]; },
    async transaction(work, { isolation = 'READ COMMITTED' } = {}) {
      if (scope.getStore()) throw new Error('Nested transactions require explicit savepoints');
      if (!['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'].includes(isolation)) throw new Error('Invalid isolation');
      const client = await pool.connect();
      let failure;
      try {
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        const result = await scope.run(client, () => work());
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) { failure=rollbackError; }
        throw error;
      } finally { client.release(failure); }
    },
    close: () => pool.end()
  };
}
module.exports = { createPostgresStore };
