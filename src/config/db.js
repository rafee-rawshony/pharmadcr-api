import oracledb from 'oracledb';
import 'dotenv/config';

oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
oracledb.autoCommit = true;
oracledb.fetchAsString = [oracledb.CLOB];

let poolPromise = null;

/**
 * Return a connection from the shared Oracle connection pool.
 */
export async function getConnection() {
  const { DB_USER, DB_PASSWORD, DB_CONNECT_STRING } = process.env;
  if (!DB_USER || !DB_PASSWORD || !DB_CONNECT_STRING) {
    throw new Error('Database environment variables (DB_USER, DB_PASSWORD, DB_CONNECT_STRING) are not configured');
  }

  if (!poolPromise) {
    poolPromise = oracledb
      .createPool({
        user: DB_USER,
        password: DB_PASSWORD,
        connectString: DB_CONNECT_STRING,
        poolMin: 0,
        poolMax: 10,
        poolIncrement: 1,
      })
      .catch((err) => {
        poolPromise = null;
        throw err;
      });
  }

  const pool = await poolPromise;
  return pool.getConnection();
}

/**
 * Safely close an Oracle connection without masking prior errors.
 */
export async function closeConnection(connection) {
  if (!connection) return;
  try {
    await connection.close();
  } catch (err) {
    console.error('Failed to close Oracle connection:', err.message);
  }
}

/**
 * Safely roll back an Oracle transaction without throwing on dead connections.
 */
export async function safeRollback(connection) {
  if (!connection) return;
  try {
    await connection.rollback();
  } catch (err) {
    console.error('Failed to rollback Oracle transaction:', err.message);
  }
}

/**
 * Drain and close the shared Oracle connection pool during shutdown.
 */
export async function closePool() {
  if (!poolPromise) return;
  try {
    const pool = await poolPromise;
    await pool.close(5);
  } catch (err) {
    console.error('Failed to close Oracle pool:', err.message);
  } finally {
    poolPromise = null;
  }
}