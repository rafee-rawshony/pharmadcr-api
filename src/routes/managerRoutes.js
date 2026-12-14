import express from 'express';
import oracledb from 'oracledb';
import { getConnection, closeConnection, safeRollback } from '../config/db.js';
import { authenticateToken, authorizeRoles } from '../middleware/authMiddleware.js';
import { fetchPendingDoctors } from './doctorRoutes.js';
import { logActivity, detectSourcePlatform, AUDIT_ACTIONS } from '../utils/auditLogger.js';

const router = express.Router();

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseDateInput(value, fieldName, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`${fieldName} is required`);
    return null;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid date format for ${fieldName}`);
  }
  return parsed;
}

function formatDoctorDisplayName(title, fullName) {
  const rawName = String(fullName || '').trim();
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) return rawName;
  return rawName.toLowerCase().startsWith(cleanTitle.toLowerCase())
    ? rawName
    : `${cleanTitle} ${rawName}`.trim();
}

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
//    Manager & Admin summary stats, per-MPO chamber progress, and pending doctors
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

      // 1. Fetch active MPOs, today's visit/prescription counts, and active tour cycle chamber progress
      const teamQuery = isAdmin
        ? `SELECT u.mpo_id,
                  u.full_name,
                  t.territory_name,
                  (SELECT COUNT(*)
                   FROM visit_logs vl
                   WHERE vl.mpo_id = u.mpo_id
                     AND TRUNC(vl.visit_date) = TRUNC(SYSDATE)) AS visit_count,
                  (SELECT COUNT(*)
                   FROM prescription_captures pc
                   WHERE pc.mpo_id = u.mpo_id
                     AND TRUNC(CAST(pc.capture_time AS DATE)) = TRUNC(SYSDATE)) AS prescription_count,
                  (SELECT COUNT(*)
                   FROM daily_tour_plans tp
                   WHERE tp.mpo_id = u.mpo_id
                     AND TRUNC(tp.planned_date) = (
                       SELECT MAX(TRUNC(planned_date)) FROM daily_tour_plans WHERE mpo_id = u.mpo_id
                     )) AS assigned_chambers,
                  (SELECT COUNT(*)
                   FROM daily_tour_plans tp
                   WHERE tp.mpo_id = u.mpo_id
                     AND UPPER(tp.status) = 'VISITED'
                     AND TRUNC(tp.planned_date) = (
                       SELECT MAX(TRUNC(planned_date)) FROM daily_tour_plans WHERE mpo_id = u.mpo_id
                     )) AS visited_chambers
           FROM mpo_users u
           LEFT JOIN territories t ON u.territory_id = t.territory_id
           WHERE u.role = 'MPO'
             AND u.is_active = 1
           ORDER BY u.full_name ASC`
        : `SELECT u.mpo_id,
                  u.full_name,
                  t.territory_name,
                  (SELECT COUNT(*)
                   FROM visit_logs vl
                   WHERE vl.mpo_id = u.mpo_id
                     AND TRUNC(vl.visit_date) = TRUNC(SYSDATE)) AS visit_count,
                  (SELECT COUNT(*)
                   FROM prescription_captures pc
                   WHERE pc.mpo_id = u.mpo_id
                     AND TRUNC(CAST(pc.capture_time AS DATE)) = TRUNC(SYSDATE)) AS prescription_count,
                  (SELECT COUNT(*)
                   FROM daily_tour_plans tp
                   WHERE tp.mpo_id = u.mpo_id
                     AND TRUNC(tp.planned_date) = (
                       SELECT MAX(TRUNC(planned_date)) FROM daily_tour_plans WHERE mpo_id = u.mpo_id
                     )) AS assigned_chambers,
                  (SELECT COUNT(*)
                   FROM daily_tour_plans tp
                   WHERE tp.mpo_id = u.mpo_id
                     AND UPPER(tp.status) = 'VISITED'
                     AND TRUNC(tp.planned_date) = (
                       SELECT MAX(TRUNC(planned_date)) FROM daily_tour_plans WHERE mpo_id = u.mpo_id
                     )) AS visited_chambers
           FROM mpo_users u
           LEFT JOIN territories t ON u.territory_id = t.territory_id
           WHERE u.role = 'MPO'
             AND u.is_active = 1
             AND u.manager_id = :manager_id
           ORDER BY u.full_name ASC`;

      const teamBinds = isAdmin ? {} : { manager_id: mpo_id };
      const teamResult = await connection.execute(teamQuery, teamBinds);

      let totalVisitsToday = 0;
      let totalPrescriptionsToday = 0;

      const teamActivity = teamResult.rows.map((row) => {
        const visits = Number(row.VISIT_COUNT) || 0;
        const prescriptions = Number(row.PRESCRIPTION_COUNT) || 0;
        const assigned = Number(row.ASSIGNED_CHAMBERS) || 0;
        const visited = Number(row.VISITED_CHAMBERS) || 0;
        const pending = Math.max(0, assigned - visited);

        totalVisitsToday += visits;
        totalPrescriptionsToday += prescriptions;

        return {
          mpo_id: row.MPO_ID,
          full_name: row.FULL_NAME,
          territory_name: row.TERRITORY_NAME || null,
          visit_count: visits,
          prescription_count: prescriptions,
          assigned_calls: assigned,
          completed_calls: visited,
          pending_calls: pending,
          assigned_chambers: assigned,
          visited_chambers: visited,
          pending_chambers: pending,
        };
      });

      // 2. Fetch active call plans across the team's latest planned cycle
      const activeCallPlansQuery = isAdmin
        ? `SELECT tp.plan_id,
                  tp.mpo_id,
                  u.full_name AS mpo_name,
                  tp.doctor_id,
                  d.title,
                  d.full_name AS doctor_name,
                  d.specialty,
                  d.chamber_address,
                  t.territory_name,
                  TO_CHAR(tp.planned_date, 'YYYY-MM-DD') AS planned_date,
                  tp.status,
                  tp.call_notes
           FROM daily_tour_plans tp
           JOIN mpo_users u ON tp.mpo_id = u.mpo_id
           JOIN doctors d ON tp.doctor_id = d.doctor_id
           LEFT JOIN territories t ON d.territory_id = t.territory_id
           WHERE u.role = 'MPO'
             AND u.is_active = 1
             AND TRUNC(tp.planned_date) = (
               SELECT MAX(TRUNC(tp2.planned_date))
               FROM daily_tour_plans tp2
               WHERE tp2.mpo_id = tp.mpo_id
             )
           ORDER BY tp.planned_date DESC, u.full_name ASC, tp.plan_id ASC`
        : `SELECT tp.plan_id,
                  tp.mpo_id,
                  u.full_name AS mpo_name,
                  tp.doctor_id,
                  d.title,
                  d.full_name AS doctor_name,
                  d.specialty,
                  d.chamber_address,
                  t.territory_name,
                  TO_CHAR(tp.planned_date, 'YYYY-MM-DD') AS planned_date,
                  tp.status,
                  tp.call_notes
           FROM daily_tour_plans tp
           JOIN mpo_users u ON tp.mpo_id = u.mpo_id
           JOIN doctors d ON tp.doctor_id = d.doctor_id
           LEFT JOIN territories t ON d.territory_id = t.territory_id
           WHERE u.role = 'MPO'
             AND u.is_active = 1
             AND u.manager_id = :manager_id
             AND TRUNC(tp.planned_date) = (
               SELECT MAX(TRUNC(tp2.planned_date))
               FROM daily_tour_plans tp2
               WHERE tp2.mpo_id = tp.mpo_id
             )
           ORDER BY tp.planned_date DESC, u.full_name ASC, tp.plan_id ASC`;

      const activePlansResult = await connection.execute(activeCallPlansQuery, teamBinds);
      const activeCallPlans = activePlansResult.rows.map((row) => ({
        plan_id: row.PLAN_ID,
        mpo_id: row.MPO_ID,
        mpo_name: row.MPO_NAME,
        doctor_id: row.DOCTOR_ID,
        doctor_name: formatDoctorDisplayName(row.TITLE, row.DOCTOR_NAME),
        specialty: row.SPECIALTY,
        chamber_address: row.CHAMBER_ADDRESS,
        territory_name: row.TERRITORY_NAME || null,
        planned_date: row.PLANNED_DATE,
        status: row.STATUS,
        call_notes: row.CALL_NOTES || null,
      }));

      // 3. Count pending doctor discovery tasks assigned by this manager (or all for ADMIN)
      const tasksResult = await connection.execute(
        isAdmin
          ? `SELECT COUNT(*) AS cnt FROM doctor_discovery_tasks WHERE status = 'PENDING'`
          : `SELECT COUNT(*) AS cnt FROM doctor_discovery_tasks WHERE status = 'PENDING' AND manager_id = :manager_id`,
        isAdmin ? {} : { manager_id: mpo_id }
      );
      const pendingTasksCount = Number(tasksResult.rows[0]?.CNT) || 0;

      // 4. Fetch pending doctor enlistment requests
      const pendingDoctors = await fetchPendingDoctors(connection, req.user);

      res.json({
        success: true,
        data: {
          summary: {
            total_mpos: teamActivity.length,
            today_visits: totalVisitsToday,
            today_prescriptions: totalPrescriptionsToday,
            pending_doctors: pendingDoctors.length,
            pending_tasks: pendingTasksCount,
          },
          team_activity: teamActivity,
          active_call_plans: activeCallPlans,
          active_tour_plans: activeCallPlans,
          pending_doctors: pendingDoctors,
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

// ============================================================================
// 0B. GET /api/v1/manager/mpo/:mpoId/call-plan & /mpo/:mpoId/chambers
//     Detailed Visited (COMPLETED) vs Not Visited (PENDING) chamber breakdown
// ============================================================================
async function handleGetMpoCallPlan(req, res) {
  const mpoId = Number(req.params.mpoId);
  if (!Number.isInteger(mpoId) || mpoId <= 0) {
    return res.status(400).json({ success: false, message: 'Invalid mpoId parameter' });
  }

  let conn;
  try {
    conn = await getConnection();

    const check = await verifyMpoUnderManager(conn, mpoId, req.user);
    if (!check.ok) {
      return res.status(check.status).json({ success: false, message: check.message });
    }

    const chambersRes = await conn.execute(
      `SELECT
         p.plan_id,
         p.doctor_id,
         d.title,
         d.full_name AS doctor_name,
         d.specialty,
         d.chamber_address,
         TO_CHAR(p.planned_date, 'YYYY-MM-DD') AS planned_date,
         p.status AS plan_status,
         v.visit_id,
         TO_CHAR(v.visit_date, 'YYYY-MM-DD HH24:MI') AS visit_date,
         v.visit_shift,
         v.distance_meters,
         v.remarks,
         (SELECT COUNT(*)
          FROM prescription_captures pc
          WHERE pc.mpo_id = p.mpo_id
            AND pc.doctor_id = p.doctor_id
            AND TRUNC(CAST(pc.capture_time AS DATE)) >= TRUNC(p.planned_date)) AS prescription_count
       FROM daily_tour_plans p
       JOIN doctors d ON p.doctor_id = d.doctor_id
       OUTER APPLY (
         SELECT vl.visit_id, vl.visit_date, vl.visit_shift, vl.distance_meters, vl.remarks
         FROM visit_logs vl
         WHERE vl.mpo_id = p.mpo_id
           AND vl.doctor_id = p.doctor_id
           AND (vl.plan_id = p.plan_id OR TRUNC(vl.visit_date) >= TRUNC(p.planned_date))
         ORDER BY vl.visit_date DESC
         FETCH FIRST 1 ROW ONLY
       ) v
       WHERE p.mpo_id = :mpoId
         AND TRUNC(p.planned_date) = (
           SELECT MAX(TRUNC(planned_date)) FROM daily_tour_plans WHERE mpo_id = :mpoId
         )
       ORDER BY d.full_name ASC`,
      { mpoId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const visitedChambers = [];
    const notVisitedChambers = [];

    for (const r of chambersRes.rows) {
      const isVisited = r.VISIT_ID !== null || String(r.PLAN_STATUS).toUpperCase() === 'VISITED';
      const fullName = formatDoctorDisplayName(r.TITLE, r.DOCTOR_NAME);

      const item = {
        plan_id: r.PLAN_ID,
        doctor_id: r.DOCTOR_ID,
        doctor_name: fullName,
        specialty: r.SPECIALTY,
        chamber_address: r.CHAMBER_ADDRESS,
        planned_date: r.PLANNED_DATE,
        status: isVisited ? 'VISITED' : 'PENDING',
        visit_id: r.VISIT_ID || null,
        visit_date: r.VISIT_DATE || null,
        visit_shift: r.VISIT_SHIFT || null,
        distance_meters: r.DISTANCE_METERS ?? null,
        remarks: r.REMARKS || null,
        prescription_count: Number(r.PRESCRIPTION_COUNT || 0),
      };

      if (isVisited) {
        visitedChambers.push(item);
      } else {
        notVisitedChambers.push(item);
      }
    }

    res.json({
      success: true,
      mpo: {
        mpo_id: check.mpo.MPO_ID,
        username: check.mpo.SAP_EMPLOYEE_CODE,
        full_name: check.mpo.FULL_NAME,
      },
      summary: {
        total_assigned: chambersRes.rows.length,
        visited_count: visitedChambers.length,
        not_visited_count: notVisitedChambers.length,
      },
      visited_chambers: visitedChambers,
      not_visited_chambers: notVisitedChambers,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
}

router.get(
  '/mpo/:mpoId/call-plan',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  handleGetMpoCallPlan
);

router.get(
  '/mpo/:mpoId/chambers',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  handleGetMpoCallPlan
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
                  t.region_name,
                  (SELECT COUNT(*) FROM daily_tour_plans tp
                   WHERE tp.mpo_id = u.mpo_id AND TRUNC(tp.planned_date) = TRUNC(SYSDATE)) AS today_assigned_calls,
                  (SELECT COUNT(*) FROM doctor_discovery_tasks dt
                   WHERE dt.mpo_id = u.mpo_id AND dt.status = 'PENDING') AS pending_new_doctor_tasks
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
                  t.region_name,
                  (SELECT COUNT(*) FROM daily_tour_plans tp
                   WHERE tp.mpo_id = u.mpo_id AND TRUNC(tp.planned_date) = TRUNC(SYSDATE)) AS today_assigned_calls,
                  (SELECT COUNT(*) FROM doctor_discovery_tasks dt
                   WHERE dt.mpo_id = u.mpo_id AND dt.status = 'PENDING') AS pending_new_doctor_tasks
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

// ============================================================================
// 5. POST /api/v1/manager/call-plans (Primary)
//    + POST /api/v1/manager/tour-plans & /assign-calls (Backward-Compatible Aliases)
//    Inserts rows into daily_tour_plans with status = 'PENDING'
// ============================================================================
async function handleAssignCallPlans(req, res) {
  const managerId = req.user.mpo_id;
  const { mpo_id, doctor_ids, planned_date, call_notes } = req.body || {};

  const targetMpoId = Number(mpo_id);
  if (!Number.isInteger(targetMpoId) || targetMpoId <= 0) {
    return res.status(400).json({ success: false, message: 'Valid mpo_id is required' });
  }

  if (!Array.isArray(doctor_ids) || doctor_ids.length === 0) {
    return res.status(400).json({
      success: false,
      message: 'doctor_ids array is required with at least one doctor chamber ID',
    });
  }

  let parsedDate;
  try {
    parsedDate = parseDateInput(planned_date, 'planned_date', true);
  } catch (dateErr) {
    return res.status(400).json({ success: false, message: dateErr.message });
  }

  let connection;
  try {
    connection = await getConnection();

    const check = await verifyMpoUnderManager(connection, targetMpoId, req.user);
    if (!check.ok) {
      return res.status(check.status).json({ success: false, message: check.message });
    }

    const assignedDoctorIds = [];
    const skippedDoctorIds = [];

    for (const rawDocId of doctor_ids) {
      const docId = Number(rawDocId);
      if (!Number.isInteger(docId) || docId <= 0) {
        throw new Error(`Invalid doctor_id in list: ${rawDocId}`);
      }

      const docCheck = await connection.execute(
        `SELECT doctor_id FROM doctors WHERE doctor_id = :doctor_id AND approval_status = 'ACTIVE'`,
        { doctor_id: docId }
      );
      if (docCheck.rows.length === 0) {
        throw new Error(`Enlisted doctor chamber with ID ${docId} not found`);
      }

      // Chamber-locking check: skip doctors already assigned on this date or active in PENDING/PLANNED cycle
      const activeLockCheck = await connection.execute(
        `SELECT COUNT(*) AS cnt
         FROM daily_tour_plans
         WHERE mpo_id = :mpo_id
           AND doctor_id = :doctor_id
           AND (
             TRUNC(planned_date) = TRUNC(:planned_date)
             OR UPPER(status) IN ('PENDING', 'PLANNED')
           )`,
        { mpo_id: targetMpoId, doctor_id: docId, planned_date: parsedDate }
      );

      if (activeLockCheck.rows[0].CNT > 0) {
        skippedDoctorIds.push(docId);
        continue;
      }

      await connection.execute(
        `INSERT INTO daily_tour_plans (
           mpo_id, doctor_id, planned_date, status, assigned_by_manager_id, call_notes
         ) VALUES (
           :mpo_id, :doctor_id, :planned_date, 'PENDING', :manager_id, :call_notes
         )`,
        {
          mpo_id: targetMpoId,
          doctor_id: docId,
          planned_date: parsedDate,
          manager_id: managerId,
          call_notes: isNonEmptyString(call_notes) ? call_notes.trim() : null,
        },
        { autoCommit: false }
      );

      assignedDoctorIds.push(docId);
    }

    if (assignedDoctorIds.length === 0 && skippedDoctorIds.length > 0) {
      await safeRollback(connection);
      return res.status(409).json({
        success: false,
        message: 'One or more selected doctor chambers are already assigned in an active call plan.',
        mpo_id: targetMpoId,
        planned_date,
        assigned_count: 0,
        assigned_doctor_ids: [],
        skipped_already_assigned_ids: skippedDoctorIds,
      });
    }

    if (assignedDoctorIds.length > 0) {
      await logActivity({
        conn: connection,
        actorId: managerId,
        actorRole: req.user.role,
        sourcePlatform: detectSourcePlatform(req, 'APP'),
        actionType: AUDIT_ACTIONS.CALL_PLAN_ASSIGNED,
        entityType: 'CALL_PLAN',
        entityId: targetMpoId,
        territoryId: check.mpo.TERRITORY_ID || req.user.territory_id || null,
        description: `Assigned Call Plan (${assignedDoctorIds.length} doctor chamber(s)) to MPO ${check.mpo.FULL_NAME}`,
      });
    }

    await connection.commit();

    res.status(201).json({
      success: true,
      message:
        skippedDoctorIds.length > 0
          ? 'Call plan assigned to MPO successfully. One or more selected doctor chambers are already assigned in an active call plan.'
          : 'Call plan assigned to MPO successfully',
      mpo_id: targetMpoId,
      planned_date,
      assigned_count: assignedDoctorIds.length,
      assigned_doctor_ids: assignedDoctorIds,
      skipped_already_assigned_ids: skippedDoctorIds,
    });
  } catch (error) {
    await safeRollback(connection);
    res.status(400).json({
      success: false,
      message: 'Failed to assign call plan',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
}

router.post(
  '/call-plans',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  handleAssignCallPlans
);

router.post(
  '/tour-plans',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  handleAssignCallPlans
);

router.post(
  '/assign-calls',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  handleAssignCallPlans
);

// ============================================================================
// 6. POST /api/v1/manager/doctor-tasks
//    Manager instructs an MPO to visit an area and add a new Chamber / Doctor
// ============================================================================
router.post(
  '/doctor-tasks',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    const managerId = req.user.mpo_id;
    const { mpo_id, territory_id, target_location, doctor_name_hint, instructions, due_date } =
      req.body || {};

    const targetMpoId = Number(mpo_id);
    if (!Number.isInteger(targetMpoId) || targetMpoId <= 0) {
      return res.status(400).json({ success: false, message: 'Valid mpo_id is required' });
    }

    if (!isNonEmptyString(target_location)) {
      return res.status(400).json({
        success: false,
        message: 'target_location (hospital/market/chamber area) is required',
      });
    }

    let parsedDueDate = null;
    try {
      parsedDueDate = parseDateInput(due_date, 'due_date', false);
    } catch (dateErr) {
      return res.status(400).json({ success: false, message: dateErr.message });
    }

    let connection;
    try {
      connection = await getConnection();

      // Verify target MPO belongs to this Manager
      const check = await verifyMpoUnderManager(connection, targetMpoId, req.user);
      if (!check.ok) {
        return res.status(check.status).json({ success: false, message: check.message });
      }

      const finalTerritoryId =
        territory_id !== undefined && territory_id !== null && territory_id !== ''
          ? Number(territory_id)
          : check.mpo.TERRITORY_ID;

      const insertResult = await connection.execute(
        `INSERT INTO doctor_discovery_tasks (
           manager_id, mpo_id, territory_id, target_location,
           doctor_name_hint, instructions, due_date, status
         ) VALUES (
           :manager_id, :mpo_id, :territory_id, :target_location,
           :doctor_name_hint, :instructions, :due_date, 'PENDING'
         ) RETURNING task_id INTO :out_task_id`,
        {
          manager_id: managerId,
          mpo_id: targetMpoId,
          territory_id: finalTerritoryId,
          target_location: target_location.trim(),
          doctor_name_hint: isNonEmptyString(doctor_name_hint) ? doctor_name_hint.trim() : null,
          instructions: isNonEmptyString(instructions) ? instructions.trim() : null,
          due_date: parsedDueDate,
          out_task_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        },
        { autoCommit: true }
      );

      res.status(201).json({
        success: true,
        message: 'New chamber/doctor discovery task assigned to MPO',
        task_id: insertResult.outBinds.out_task_id[0],
        mpo_id: targetMpoId,
        status: 'PENDING',
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Failed to assign doctor discovery task',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

// ============================================================================
// 7. GET /api/v1/manager/doctor-tasks
//    View all new-chamber/doctor discovery tasks assigned by this Manager
// ============================================================================
router.get(
  '/doctor-tasks',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    const { mpo_id, role } = req.user;
    let connection;

    try {
      connection = await getConnection();

      const query =
        role === 'ADMIN'
          ? `SELECT dt.task_id, dt.mpo_id, u.sap_employee_code AS mpo_username, u.full_name AS mpo_name,
                    dt.territory_id, t.territory_name, dt.target_location, dt.doctor_name_hint,
                    dt.instructions, TO_CHAR(dt.due_date, 'YYYY-MM-DD') AS due_date,
                    dt.status, dt.created_doctor_id, dt.created_at, dt.completed_at
             FROM doctor_discovery_tasks dt
             JOIN mpo_users u ON dt.mpo_id = u.mpo_id
             LEFT JOIN territories t ON dt.territory_id = t.territory_id
             ORDER BY dt.created_at DESC`
          : `SELECT dt.task_id, dt.mpo_id, u.sap_employee_code AS mpo_username, u.full_name AS mpo_name,
                    dt.territory_id, t.territory_name, dt.target_location, dt.doctor_name_hint,
                    dt.instructions, TO_CHAR(dt.due_date, 'YYYY-MM-DD') AS due_date,
                    dt.status, dt.created_doctor_id, dt.created_at, dt.completed_at
             FROM doctor_discovery_tasks dt
             JOIN mpo_users u ON dt.mpo_id = u.mpo_id
             LEFT JOIN territories t ON dt.territory_id = t.territory_id
             WHERE dt.manager_id = :manager_id
             ORDER BY dt.created_at DESC`;

      const binds = role === 'ADMIN' ? {} : { manager_id: mpo_id };
      const result = await connection.execute(query, binds);

      res.json({
        success: true,
        tasks: result.rows,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Failed to load doctor discovery tasks',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

export default router;