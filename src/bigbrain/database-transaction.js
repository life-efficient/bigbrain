// Always pin one PostgreSQL client from BEGIN through COMMIT. SQLite owns its
// connection per handle. Callers must not start nested transactions on it.
export async function withDatabaseTransaction(db, work, { readOnly = false } = {}) {
  if (typeof work !== 'function') throw new Error('A transaction callback is required.');
  if (db.backend === 'postgres') {
    const client = await db.raw.connect();
    try {
      await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      const result = await work({ backend: 'postgres', raw: client, query: client.query.bind(client) });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  const raw = db.backend === 'sqlite' ? db.raw : db;
  raw.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const result = await work(db);
    raw.exec('COMMIT');
    return result;
  } catch (error) {
    if (raw.isTransaction !== false) raw.exec('ROLLBACK');
    throw error;
  }
}
