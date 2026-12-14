import express from 'express';
import oracledb from 'oracledb';
import { getConnection, closeConnection } from '../config/db.js';
import { authenticateToken, authorizeRoles } from '../middleware/authMiddleware.js';

const router = express.Router();
const OUT_OBJ = { outFormat: oracledb.OUT_FORMAT_OBJECT };

// GET /api/v1/logs (Admin & Manager audit logs with filters & pagination)
router.get('/', authenticateToken, authorizeRoles('ADMIN', 'MANAGER'), async (req, res) => {
  const { source_platform, action_type, mpo_id, territory_id, search } = req.query;
  const page = Math.max(1, Number(req.query.page || 1));
  const limit = Math.min(100, Math.max(10, Number(req.query.limit || 30)));
  const offset = (page - 1) * limit;

  let conn;
  try {
    conn = await getConnection();
    const conditions = ['1 = 1'];
    const filterBinds = {};

    // Manager sees logs from self, subordinate MPOs, or managed territories
    if (req.user.role === 'MANAGER') {
      conditions.push(`(
        l.actor_id = :mgrId
        OR l.actor_id IN (SELECT mpo_id FROM mpo_users WHERE manager_id = :mgrId)
        OR l.territory_id = :mgrTerritoryId
        OR l.territory_id IN (SELECT territory_id FROM territories WHERE manager_id = :mgrId)
      )`);
      filterBinds.mgrId = req.user.mpo_id;
      filterBinds.mgrTerritoryId = req.user.territory_id || -1;
    }

    if (source_platform) {
      conditions.push(`l.source_platform = :sourcePlatform`);
      filterBinds.sourcePlatform = String(source_platform).toUpperCase();
    }
    if (action_type) {
      conditions.push(`l.action_type = :actionType`);
      filterBinds.actionType = String(action_type).toUpperCase();
    }
    if (mpo_id) {
      conditions.push(`l.actor_id = :filterMpoId`);
      filterBinds.filterMpoId = Number(mpo_id);
    }
    if (territory_id) {
      conditions.push(`l.territory_id = :filterTerritoryId`);
      filterBinds.filterTerritoryId = Number(territory_id);
    }
    if (search) {
      conditions.push(`(LOWER(l.description) LIKE :q OR LOWER(u.full_name) LIKE :q)`);
      filterBinds.q = `%${String(search).trim().toLowerCase()}%`;
    }

    const whereClause = conditions.join(' AND ');

    const countResult = await conn.execute(
      `SELECT COUNT(*) AS total
       FROM activity_logs l
       LEFT JOIN mpo_users u ON l.actor_id = u.mpo_id
       WHERE ${whereClause}`,
      filterBinds,
      OUT_OBJ
    );
    const total = Number(countResult.rows[0]?.TOTAL || 0);

    const result = await conn.execute(
      `SELECT
         l.log_id,
         l.actor_id,
         u.full_name AS actor_name,
         u.sap_employee_code AS actor_code,
         l.actor_role,
         l.source_platform,
         l.action_type,
         l.entity_type,
         l.entity_id,
         l.territory_id,
         t.territory_name,
         l.description,
         l.created_at
       FROM activity_logs l
       LEFT JOIN mpo_users u ON l.actor_id = u.mpo_id
       LEFT JOIN territories t ON l.territory_id = t.territory_id
       WHERE ${whereClause}
       ORDER BY l.created_at DESC
       OFFSET :offset ROWS FETCH NEXT :limit ROWS ONLY`,
      { ...filterBinds, offset, limit },
      OUT_OBJ
    );

    const logs = result.rows.map((r) => ({
      log_id: r.LOG_ID,
      actor_id: r.ACTOR_ID,
      actor_name: r.ACTOR_NAME || 'System',
      actor_code: r.ACTOR_CODE,
      actor_role: r.ACTOR_ROLE,
      source_platform: r.SOURCE_PLATFORM,
      action_type: r.ACTION_TYPE,
      entity_type: r.ENTITY_TYPE,
      entity_id: r.ENTITY_ID,
      territory_id: r.TERRITORY_ID,
      territory_name: r.TERRITORY_NAME,
      description: r.DESCRIPTION,
      created_at: r.CREATED_AT,
    }));

    res.json({
      success: true,
      page,
      limit,
      total,
      total_pages: Math.ceil(total / limit),
      logs,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

export default router;
