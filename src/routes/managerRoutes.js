import express from 'express';
import oracledb from 'oracledb';
import { getConnection, closeConnection, safeRollback } from '../config/db.js';
import { authenticateToken, authorizeRoles } from '../middleware/authMiddleware.js';
import { fetchPendingChambers, fetchPendingDoctors } from './doctorRoutes.js';
import { logActivity, detectSourcePlatform, AUDIT_ACTIONS } from '../utils/auditLogger.js';
import { handleListVisits } from '../utils/visitHelpers.js';

const router = express.Router();

// Helper: Ensure an MPO exists and belongs to the logged-in Manager (ADMIN can access any MPO)
async function verifyMpoUnderManager(connection, mpoId, requester) {
  const result = await connection.execute(
    `SELECT mpo_id, sap_employee_code, full_name, role, territory_id, manager_id, is_active
     FROM mpo_users
     WHERE mpo_id = :mpo_id`,
    { mpo_id: mpoId }
  );

  if (result.rows.length === 0) {
    return { ok: false, status: 404, message: 'MPO user not found' };
  }

  const mpo = result.rows[0];
  if (mpo.ROLE !== 'MPO') {
    return { ok: false, status: 400, message: 'Selected user is not an MPO' };
  }

  if (requester.role === 'MANAGER' && mpo.MANAGER_ID !== requester.mpo_id) {
    return {
      ok: false,
      status: 403,
      message: 'Access denied. This MPO is not assigned under your management.',
    };
  }

  return { ok: true, mpo };
}

// ============================================================================
// 0. GET /api/v1/manager/dashboard
//    Manager & Admin summary stats, pending doctors, and pending chambers
// ============================================================================
router.get(
  '/dashboard',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    const { mpo_id, role } = req.user;
    const isAdmin = role === 'ADMIN';
    let connection;

    try {
      connection = await getConnection();

      const managerFilter = isAdmin ? '' : 'AND u.manager_id = :manager_id';
      const summaryQuery = `SELECT
                (SELECT COUNT(*)
                 FROM mpo_users u
                 WHERE u.role = 'MPO'
                   AND u.is_active = 1
                   ${managerFilter}) AS total_mpos,
                (SELECT COUNT(*)
                 FROM visit_logs vl
                 JOIN mpo_users u ON vl.mpo_id = u.mpo_id
                 WHERE u.role = 'MPO'
                   AND u.is_active = 1
                   ${managerFilter}
                   AND TRUNC(vl.visit_date) = TRUNC(SYSDATE)) AS today_visits,
                (SELECT COUNT(*)
                 FROM prescription_captures pc
                 JOIN mpo_users u ON pc.mpo_id = u.mpo_id
                 WHERE u.role = 'MPO'
                   AND u.is_active = 1
                   ${managerFilter}
                   AND TRUNC(CAST(pc.capture_time AS DATE)) = TRUNC(SYSDATE)) AS today_prescriptions
         FROM dual`;

      const teamBinds = isAdmin ? {} : { manager_id: mpo_id };
      const [summaryResult, pendingDoctors, pendingChambers] = await Promise.all([
        connection.execute(summaryQuery, teamBinds),
        fetchPendingDoctors(connection, req.user),
        fetchPendingChambers(connection, req.user),
      ]);

      const metrics = summaryResult.rows[0] || {};

      res.json({
        success: true,
        data: {
          summary: {
            total_mpos: Number(metrics.TOTAL_MPOS) || 0,
            today_visits: Number(metrics.TODAY_VISITS) || 0,
            today_prescriptions: Number(metrics.TODAY_PRESCRIPTIONS) || 0,
            pending_doctors: pendingDoctors.length,
            pending_chambers: pendingChambers.length,
          },
          pending_doctors: pendingDoctors,
          pending_chambers: pendingChambers,
        },
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Failed to load manager dashboard',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

// GET /api/v1/manager/visits & /calls - Web Portal Doctor Call Log
router.get(
  '/visits',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  handleListVisits
);

router.get(
  '/calls',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  handleListVisits
);

// ============================================================================
// 1. GET /api/v1/manager/territories
//    List available territories/areas so Manager can assign an area to an MPO
// ============================================================================
router.get(
  '/territories',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    let connection;
    try {
      connection = await getConnection();

      // If MANAGER, show territories within their area/region (or all if not restricted)
      const result = await connection.execute(
        `SELECT t.territory_id,
                t.territory_name,
                t.area_name,
                t.region_name,
                (SELECT COUNT(*) FROM doctors d
                 WHERE d.territory_id = t.territory_id AND d.approval_status = 'ACTIVE') AS active_chambers_count
         FROM territories t
         ORDER BY t.region_name ASC, t.area_name ASC, t.territory_name ASC`
      );

      res.json({
        success: true,
        territories: result.rows,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Failed to fetch territories',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

// ============================================================================
// 2. GET /api/v1/manager/mpos
//    View all MPOs reporting under the logged-in Manager (ADMIN sees all MPOs)
// ============================================================================
router.get('/mpos', authenticateToken, authorizeRoles('MANAGER', 'ADMIN'), async (req, res) => {
  const { mpo_id, role } = req.user;
  let connection;

  try {
    connection = await getConnection();

    // ADMIN sees all MPOs; MANAGER sees only MPOs where manager_id = their mpo_id
    const query =
      role === 'ADMIN'
        ? `SELECT u.mpo_id,
                  u.sap_employee_code AS username,
                  u.full_name,
                  u.mobile,
                  u.email,
                  u.is_active,
                  u.manager_id,
                  mgr.full_name AS manager_name,
                  u.territory_id,
                  t.territory_name,
                  t.area_name,
                  t.region_name
           FROM mpo_users u
           LEFT JOIN mpo_users mgr ON u.manager_id = mgr.mpo_id
           LEFT JOIN territories t ON u.territory_id = t.territory_id
           WHERE u.role = 'MPO'
           ORDER BY u.mpo_id ASC`
        : `SELECT u.mpo_id,
                  u.sap_employee_code AS username,
                  u.full_name,
                  u.mobile,
                  u.email,
                  u.is_active,
                  u.manager_id,
                  u.territory_id,
                  t.territory_name,
                  t.area_name,
                  t.region_name
           FROM mpo_users u
           LEFT JOIN territories t ON u.territory_id = t.territory_id
           WHERE u.role = 'MPO'
             AND u.manager_id = :manager_id
           ORDER BY u.mpo_id ASC`;

    const binds = role === 'ADMIN' ? {} : { manager_id: mpo_id };
    const result = await connection.execute(query, binds);

    res.json({
      success: true,
      total_mpos: result.rows.length,
      mpos: result.rows,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch subordinate MPOs',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// ============================================================================
// 3. PATCH /api/v1/manager/mpos/:mpoId/territory
//    Manager sets or updates the Area / Territory for a subordinate MPO
// ============================================================================
router.patch(
  '/mpos/:mpoId/territory',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    const mpoId = Number(req.params.mpoId);
    const territoryId = Number(req.body?.territory_id);

    if (!Number.isInteger(mpoId) || mpoId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid mpoId parameter' });
    }
    if (!Number.isInteger(territoryId) || territoryId <= 0) {
      return res.status(400).json({ success: false, message: 'Valid territory_id is required' });
    }

    let connection;
    try {
      connection = await getConnection();

      // Verify MPO belongs to this Manager
      const check = await verifyMpoUnderManager(connection, mpoId, req.user);
      if (!check.ok) {
        return res.status(check.status).json({ success: false, message: check.message });
      }

      // Verify target Territory exists
      const territoryResult = await connection.execute(
        `SELECT territory_id, territory_name, area_name, region_name
         FROM territories
         WHERE territory_id = :territory_id`,
        { territory_id: territoryId }
      );

      if (territoryResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: `Territory ID ${territoryId} not found`,
        });
      }

      // Update MPO's assigned territory
      await connection.execute(
        `UPDATE mpo_users
         SET territory_id = :territory_id
         WHERE mpo_id = :mpo_id`,
        { territory_id: territoryId, mpo_id: mpoId },
        { autoCommit: false }
      );

      await logActivity({
        conn: connection,
        actorId: req.user.mpo_id,
        actorRole: req.user.role,
        sourcePlatform: detectSourcePlatform(req, 'APP'),
        actionType: AUDIT_ACTIONS.MPO_TERRITORY_UPDATED,
        entityType: 'USER',
        entityId: mpoId,
        territoryId,
        description: `Assigned territory "${territoryResult.rows[0].TERRITORY_NAME}" to ${check.mpo.FULL_NAME}`,
      });

      await connection.commit();

      res.json({
        success: true,
        message: 'MPO area/territory updated successfully',
        mpo_id: mpoId,
        territory: territoryResult.rows[0],
      });
    } catch (error) {
      await safeRollback(connection);
      res.status(500).json({
        success: false,
        message: 'Failed to assign territory to MPO',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

// ============================================================================
// 4. GET /api/v1/manager/chambers
//    View all active chambers/doctors in Manager's area (or optional ?territory_id=)
//    so Manager can review locations and divide them among subordinate MPOs
// ============================================================================
router.get('/chambers', authenticateToken, authorizeRoles('MANAGER', 'ADMIN'), async (req, res) => {
  const { mpo_id, role } = req.user;
  const rawTerritoryId = req.query?.territory_id;
  let filterTerritoryId = null;

  if (rawTerritoryId !== undefined && rawTerritoryId !== '') {
    const parsed = Number(rawTerritoryId);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid territory_id query parameter' });
    }
    filterTerritoryId = parsed;
  }

  let connection;
  try {
    connection = await getConnection();

    // Determine Manager's area_name to show all chambers across their area
    let managerAreaName = null;
    if (role === 'MANAGER') {
      const mgrInfo = await connection.execute(
        `SELECT t.area_name
         FROM mpo_users u
         LEFT JOIN territories t ON u.territory_id = t.territory_id
         WHERE u.mpo_id = :mpo_id`,
        { mpo_id }
      );
      managerAreaName = mgrInfo.rows[0]?.AREA_NAME || null;
    }

    const result = await connection.execute(
      `SELECT d.doctor_id,
              d.bmdc_reg_no,
              d.title,
              d.full_name AS doctor_name,
              d.degree,
              d.specialty,
              d.doctor_type,
              d.hospital_name,
              d.chamber_address,
              d.chamber_lat,
              d.chamber_lng,
              d.visiting_days_hours,
              d.territory_id,
              t.territory_name,
              t.area_name,
              t.region_name
       FROM doctors d
       JOIN territories t ON d.territory_id = t.territory_id
       WHERE d.approval_status = 'ACTIVE'
         AND (:filter_territory_id IS NULL OR d.territory_id = :filter_territory_id)
         AND (:manager_area_name IS NULL OR UPPER(t.area_name) = UPPER(:manager_area_name))
       ORDER BY t.territory_name ASC, d.full_name ASC`,
      {
        filter_territory_id: { val: filterTerritoryId, type: oracledb.NUMBER },
        manager_area_name: { val: managerAreaName, type: oracledb.STRING },
      }
    );

    res.json({
      success: true,
      total_chambers: result.rows.length,
      chambers: result.rows,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch chambers list',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

export default router;