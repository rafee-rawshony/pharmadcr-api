import express from 'express';
import oracledb from 'oracledb';
import { getConnection, closeConnection, safeRollback } from '../config/db.js';
import { authenticateToken, authorizeRoles } from '../middleware/authMiddleware.js';
import { doctorPhotoUpload, handleCreateDoctorOrChamber } from './doctorRoutes.js';
import {
  handleCreateVisit,
  handleListVisits,
  prescriptionPhotoUpload,
} from '../utils/visitHelpers.js';

const router = express.Router();

const VALID_APPROVAL_STATUSES = ['PENDING', 'ACTIVE', 'APPROVED', 'REJECTED'];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function formatDoctorDisplayName(title, fullName) {
  const rawName = String(fullName || '').trim();
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) return rawName;
  return rawName.toLowerCase().startsWith(cleanTitle.toLowerCase())
    ? rawName
    : `${cleanTitle} ${rawName}`.trim();
}

// GET /api/v1/mpo/dashboard - Summary stats and recent activity for home screen
router.get('/dashboard', authenticateToken, async (req, res) => {
  const { mpo_id } = req.user;
  let connection;

  try {
    connection = await getConnection();

    // Fetch today's counts, remaining sample stock, and remaining gift stock
    const summaryResult = await connection.execute(
      `SELECT
         0 AS today_planned,
         (SELECT COUNT(*) FROM visit_logs
          WHERE mpo_id = :mpo_id AND TRUNC(visit_date) = TRUNC(SYSDATE)) AS today_visited,
         (SELECT COUNT(*) FROM prescription_captures
          WHERE mpo_id = :mpo_id AND TRUNC(CAST(capture_time AS DATE)) = TRUNC(SYSDATE)) AS today_prescriptions,
         (SELECT COUNT(pi.rx_item_id)
          FROM prescription_items pi
          JOIN prescription_captures pc ON pi.prescription_id = pc.prescription_id
          WHERE pc.mpo_id = :mpo_id
            AND TRUNC(CAST(pc.capture_time AS DATE)) = TRUNC(SYSDATE)) AS today_brand_meds_count,
         (SELECT NVL(SUM(available_qty), 0) FROM mpo_sample_stocks
          WHERE mpo_id = :mpo_id) AS total_sample_stock,
         (SELECT NVL(SUM(vgi.qty_given), 0)
          FROM visit_gift_items vgi
          JOIN visit_logs vl ON vgi.visit_id = vl.visit_id
          WHERE vl.mpo_id = :mpo_id
            AND TRUNC(vl.visit_date) = TRUNC(SYSDATE)) AS today_gifts_given,
         (SELECT NVL(SUM(available_qty), 0) FROM mpo_gift_stocks
          WHERE mpo_id = :mpo_id) AS total_gift_stock
       FROM dual`,
      { mpo_id }
    );

    // Fetch last 5 doctor visits including distributed gift items and gift photo
    const recentVisitsResult = await connection.execute(
      `SELECT v.visit_id,
              TO_CHAR(v.visit_date, 'YYYY-MM-DD') AS visit_date,
              v.check_in_time,
              v.distance_meters,
              v.remarks,
              v.gift_image_url,
              v.sap_sync_status,
              v.sap_doc_number,
              d.title,
              d.full_name AS doctor_name,
              d.specialty,
              NVL(SUM(vgi.qty_given), 0) AS gifts_qty_given,
              LISTAGG(pi.gift_name || ' (x' || vgi.qty_given || ')', ', ')
                WITHIN GROUP (ORDER BY vgi.visit_gift_id) AS gifts_given
       FROM visit_logs v
       JOIN doctors d ON v.doctor_id = d.doctor_id
       LEFT JOIN visit_gift_items vgi ON v.visit_id = vgi.visit_id
       LEFT JOIN promotional_items pi ON vgi.gift_id = pi.gift_id
       WHERE v.mpo_id = :mpo_id
       GROUP BY v.visit_id, TO_CHAR(v.visit_date, 'YYYY-MM-DD'), v.check_in_time,
                v.distance_meters, v.remarks, v.gift_image_url, v.sap_sync_status,
                v.sap_doc_number, d.title, d.full_name, d.specialty, v.created_at
       ORDER BY v.created_at DESC
       FETCH FIRST 5 ROWS ONLY`,
      { mpo_id }
    );

    // Fetch last 5 prescriptions with medicine names and count
    const recentRxResult = await connection.execute(
      `SELECT pc.prescription_id,
              pc.pharmacy_name,
              pc.image_url,
              pc.capture_time,
              pc.sap_sync_status,
              pc.sap_doc_number,
              d.title,
              d.full_name AS doctor_name,
              COUNT(pi.rx_item_id) AS brand_meds_count,
              LISTAGG(pi.medicine_name, ', ') WITHIN GROUP (ORDER BY pi.rx_item_id) AS brand_medicines
       FROM prescription_captures pc
       JOIN doctors d ON pc.doctor_id = d.doctor_id
       LEFT JOIN prescription_items pi ON pc.prescription_id = pi.prescription_id
       WHERE pc.mpo_id = :mpo_id
       GROUP BY pc.prescription_id, pc.pharmacy_name, pc.image_url, pc.capture_time,
                pc.sap_sync_status, pc.sap_doc_number, d.title, d.full_name, pc.created_at
       ORDER BY pc.created_at DESC
       FETCH FIRST 5 ROWS ONLY`,
      { mpo_id }
    );

    res.json({
      success: true,
      summary: summaryResult.rows[0],
      recent_visits: recentVisitsResult.rows,
      recent_prescriptions: recentRxResult.rows,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to load dashboard data',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// POST /api/v1/mpo/doctors - Submit a new doctor + chamber OR add chamber to existing doctor
router.post('/doctors', authenticateToken, doctorPhotoUpload, handleCreateDoctorOrChamber);

// GET & POST Doctor Calls (/api/v1/mpo/visits & /api/v1/mpo/calls)
router.get('/visits', authenticateToken, handleListVisits);
router.post('/visits', authenticateToken, prescriptionPhotoUpload, handleCreateVisit);
router.get('/calls', authenticateToken, handleListVisits);
router.post('/calls', authenticateToken, prescriptionPhotoUpload, handleCreateVisit);

// GET /api/v1/mpo/doctors - List doctors submitted by this MPO along with approval status & rejection_reason
router.get('/doctors', authenticateToken, async (req, res) => {
  const { mpo_id } = req.user;
  let connection;

  try {
    connection = await getConnection();
    const result = await connection.execute(
      `SELECT doctor_id, bmdc_reg_no, title, full_name, degree, specialty,
              doctor_type, doctor_class, designation,
              COALESCE(phone_number, mobile) AS phone_number,
              chamber_address, nameplate_image_url,
              approval_status, rejection_reason,
              COALESCE(rejection_comment, rejection_reason) AS rejection_comment,
              TO_CHAR(created_at, 'YYYY-MM-DD') AS created_at
       FROM doctors
       WHERE created_by_mpo_id = :mpo_id
       ORDER BY created_at DESC`,
      { mpo_id }
    );

    res.json({
      success: true,
      doctors: result.rows,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch submitted doctors',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// GET /api/v1/mpo/doctors/requests - List doctor requests submitted by this MPO
router.get('/doctors/requests', authenticateToken, async (req, res) => {
  const { mpo_id } = req.user;
  let connection;

  try {
    connection = await getConnection();

    const result = await connection.execute(
      `SELECT doctor_id, bmdc_reg_no, title, full_name, degree, specialty,
              doctor_type, chamber_address, nameplate_image_url,
              approval_status, created_at
       FROM doctors
       WHERE created_by_mpo_id = :mpo_id
       ORDER BY created_at DESC`,
      { mpo_id }
    );

    res.json({
      success: true,
      requests: result.rows,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to load doctor requests',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// GET /api/v1/mpo/rejected-proposals - Recent (30d) rejected doctor & chamber proposals for App Home notices
router.get(
  '/rejected-proposals',
  authenticateToken,
  authorizeRoles('MPO', 'MANAGER'),
  async (req, res) => {
    const { mpo_id } = req.user;
    let connection;

    try {
      connection = await getConnection();

      const [rejectedDoctorsRes, rejectedChambersRes] = await Promise.all([
        connection.execute(
          `SELECT d.doctor_id,
                  d.title,
                  d.full_name,
                  COALESCE(ch.chamber_name, d.hospital_name, ch.chamber_address, d.chamber_address) AS chamber_name,
                  COALESCE(d.rejection_comment, d.rejection_reason) AS rejection_reason,
                  (
                    SELECT u.full_name
                    FROM activity_logs al
                    JOIN mpo_users u ON al.actor_id = u.mpo_id
                    WHERE al.entity_type = 'DOCTOR'
                      AND al.entity_id = d.doctor_id
                      AND al.action_type = 'DOCTOR_VERIFIED'
                      AND UPPER(al.description) LIKE 'REJECTED%'
                    ORDER BY al.created_at DESC
                    FETCH FIRST 1 ROW ONLY
                  ) AS reviewed_by_name,
                  COALESCE(d.updated_at, d.created_at) AS reviewed_at
           FROM doctors d
           OUTER APPLY (
             SELECT dc.chamber_name, dc.chamber_address
             FROM doctor_chambers dc
             WHERE dc.doctor_id = d.doctor_id
             ORDER BY dc.chamber_id ASC
             FETCH FIRST 1 ROW ONLY
           ) ch
           WHERE d.created_by_mpo_id = :mpo_id
             AND UPPER(d.approval_status) = 'REJECTED'
             AND COALESCE(d.updated_at, d.created_at) >= SYSTIMESTAMP - INTERVAL '30' DAY
           ORDER BY COALESCE(d.updated_at, d.created_at) DESC`,
          { mpo_id }
        ),
        connection.execute(
          `SELECT dc.chamber_id,
                  dc.doctor_id,
                  d.title,
                  d.full_name,
                  COALESCE(dc.chamber_name, dc.chamber_address) AS chamber_name,
                  dc.rejection_comment AS rejection_reason,
                  (
                    SELECT u.full_name
                    FROM activity_logs al
                    JOIN mpo_users u ON al.actor_id = u.mpo_id
                    WHERE al.entity_type = 'CHAMBER'
                      AND al.entity_id = dc.chamber_id
                      AND al.action_type = 'CHAMBER_VERIFIED'
                      AND UPPER(al.description) LIKE 'REJECTED%'
                    ORDER BY al.created_at DESC
                    FETCH FIRST 1 ROW ONLY
                  ) AS reviewed_by_name,
                  COALESCE(dc.updated_at, dc.created_at) AS reviewed_at
           FROM doctor_chambers dc
           JOIN doctors d ON dc.doctor_id = d.doctor_id
           WHERE dc.created_by_mpo_id = :mpo_id
             AND UPPER(dc.status) = 'REJECTED'
             AND UPPER(d.approval_status) <> 'REJECTED'
             AND COALESCE(dc.updated_at, dc.created_at) >= SYSTIMESTAMP - INTERVAL '30' DAY
           ORDER BY COALESCE(dc.updated_at, dc.created_at) DESC`,
          { mpo_id }
        ),
      ]);

      const doctorItems = rejectedDoctorsRes.rows.map((r) => ({
        request_type: 'NEW_DOCTOR',
        id: r.DOCTOR_ID,
        doctor_name: formatDoctorDisplayName(r.TITLE, r.FULL_NAME),
        chamber_name: r.CHAMBER_NAME || null,
        rejection_reason: r.REJECTION_REASON || null,
        reviewed_by_name: r.REVIEWED_BY_NAME || null,
        reviewed_at: r.REVIEWED_AT || null,
      }));

      const chamberItems = rejectedChambersRes.rows.map((r) => ({
        request_type: 'ADD_CHAMBER',
        id: r.CHAMBER_ID,
        doctor_id: r.DOCTOR_ID,
        doctor_name: formatDoctorDisplayName(r.TITLE, r.FULL_NAME),
        chamber_name: r.CHAMBER_NAME || null,
        rejection_reason: r.REJECTION_REASON || null,
        reviewed_by_name: r.REVIEWED_BY_NAME || null,
        reviewed_at: r.REVIEWED_AT || null,
      }));

      const items = [...doctorItems, ...chamberItems].sort(
        (a, b) => new Date(b.reviewed_at || 0).getTime() - new Date(a.reviewed_at || 0).getTime()
      );

      res.json({
        success: true,
        count: items.length,
        items,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Failed to load rejected proposals',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

// PATCH /api/v1/mpo/doctors/:doctorId/approval - Approve or reject a doctor request (MANAGER or ADMIN only)
router.patch(
  '/doctors/:doctorId/approval',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    const doctorId = Number(req.params.doctorId);
    if (!Number.isInteger(doctorId) || doctorId <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid doctorId parameter',
      });
    }

    const rawStatus = req.body?.approval_status ?? req.body?.action;
    const rawInput = typeof rawStatus === 'string' ? rawStatus.trim().toUpperCase() : '';

    if (!VALID_APPROVAL_STATUSES.includes(rawInput)) {
      return res.status(400).json({
        success: false,
        message: `Invalid approval_status. Allowed: ${VALID_APPROVAL_STATUSES.join(', ')}`,
      });
    }

    const status = rawInput === 'APPROVED' ? 'ACTIVE' : rawInput;
    const chamberStatus = status === 'REJECTED' ? 'REJECTED' : status === 'ACTIVE' ? 'APPROVED' : 'PENDING';
    const rawComment = req.body?.comment ?? req.body?.rejection_comment ?? req.body?.rejection_reason;
    const cleanComment = isNonEmptyString(rawComment) ? rawComment.trim() : null;

    if (status === 'REJECTED' && !cleanComment) {
      return res.status(400).json({
        success: false,
        message: 'A rejection comment is required when rejecting a doctor',
      });
    }

    let connection;
    try {
      connection = await getConnection();

      const result = await connection.execute(
        `UPDATE doctors
         SET approval_status = :status,
             rejection_reason = :rejection_reason,
             rejection_comment = :rejection_comment,
             updated_at = SYSTIMESTAMP
         WHERE doctor_id = :doctor_id`,
        {
          status,
          rejection_reason: status === 'REJECTED' ? cleanComment : null,
          rejection_comment: status === 'REJECTED' ? cleanComment : null,
          doctor_id: doctorId,
        },
        { autoCommit: false }
      );

      if (result.rowsAffected === 0) {
        await safeRollback(connection);
        return res.status(404).json({
          success: false,
          message: 'Doctor not found',
        });
      }

      if (status === 'ACTIVE' || status === 'REJECTED') {
        await connection.execute(
          `UPDATE doctor_chambers
           SET status = :chamber_status,
               rejection_comment = :rejection_comment,
               updated_at = SYSTIMESTAMP
           WHERE doctor_id = :doctor_id
             AND UPPER(status) = 'PENDING'`,
          {
            chamber_status: chamberStatus,
            rejection_comment: status === 'REJECTED' ? cleanComment : null,
            doctor_id: doctorId,
          },
          { autoCommit: false }
        );
      }

      await connection.commit();

      res.json({
        success: true,
        message: `Doctor status updated to ${status}`,
        doctor_id: doctorId,
        approval_status: status,
      });
    } catch (error) {
      await safeRollback(connection);
      res.status(500).json({
        success: false,
        message: 'Failed to update doctor status',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

// GET /api/v1/mpo/reports/gifts - Manager & Admin report of gift items distributed by MPOs
router.get(
  '/reports/gifts',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    const rawMpoId = req.query?.mpo_id;
    let filterMpoId = null;

    if (rawMpoId !== undefined && rawMpoId !== '') {
      const parsed = Number(rawMpoId);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return res.status(400).json({
          success: false,
          message: 'Invalid mpo_id query parameter',
        });
      }
      filterMpoId = parsed;
    }

    let connection;
    try {
      connection = await getConnection();

      // 1. Overall gift summary per MPO
      const mpoSummaryResult = await connection.execute(
        `SELECT u.mpo_id,
                u.sap_employee_code AS username,
                u.full_name AS mpo_name,
                t.territory_name,
                NVL((SELECT SUM(vgi.qty_given)
                     FROM visit_gift_items vgi
                     JOIN visit_logs vl ON vgi.visit_id = vl.visit_id
                     WHERE vl.mpo_id = u.mpo_id), 0) AS total_gifts_distributed,
                NVL((SELECT SUM(gs.available_qty)
                     FROM mpo_gift_stocks gs
                     WHERE gs.mpo_id = u.mpo_id), 0) AS remaining_gift_stock
         FROM mpo_users u
         LEFT JOIN territories t ON u.territory_id = t.territory_id
         WHERE u.role = 'MPO'
           AND (:filter_mpo_id IS NULL OR u.mpo_id = :filter_mpo_id)
         ORDER BY u.mpo_id ASC`,
        { filter_mpo_id: { val: filterMpoId, type: oracledb.NUMBER } }
      );

      // 2. Item-wise breakdown per MPO
      const itemBreakdownResult = await connection.execute(
        `SELECT u.mpo_id,
                u.sap_employee_code AS username,
                u.full_name AS mpo_name,
                g.gift_id,
                g.gift_code,
                g.gift_name,
                NVL(SUM(vgi.qty_given), 0) AS total_given,
                NVL(MAX(gs.available_qty), 0) AS remaining_stock
         FROM mpo_users u
         CROSS JOIN promotional_items g
         LEFT JOIN visit_logs vl ON vl.mpo_id = u.mpo_id
         LEFT JOIN visit_gift_items vgi ON vgi.visit_id = vl.visit_id AND vgi.gift_id = g.gift_id
         LEFT JOIN mpo_gift_stocks gs ON gs.mpo_id = u.mpo_id AND gs.gift_id = g.gift_id
         WHERE u.role = 'MPO'
           AND g.is_active = 1
           AND (:filter_mpo_id IS NULL OR u.mpo_id = :filter_mpo_id)
         GROUP BY u.mpo_id, u.sap_employee_code, u.full_name, g.gift_id, g.gift_code, g.gift_name
         ORDER BY u.mpo_id ASC, g.gift_id ASC`,
        { filter_mpo_id: { val: filterMpoId, type: oracledb.NUMBER } }
      );

      // 3. Visit-by-visit gift distribution logs with doctor & photo URL
      const distributionsResult = await connection.execute(
        `SELECT v.visit_id,
                TO_CHAR(v.visit_date, 'YYYY-MM-DD') AS visit_date,
                u.mpo_id,
                u.sap_employee_code AS username,
                u.full_name AS mpo_name,
                d.doctor_id,
                d.title || ' ' || d.full_name AS doctor_name,
                d.specialty,
                v.gift_image_url,
                SUM(vgi.qty_given) AS total_qty,
                LISTAGG(g.gift_name || ' (x' || vgi.qty_given || ')', ', ')
                  WITHIN GROUP (ORDER BY vgi.visit_gift_id) AS items_detail
         FROM visit_logs v
         JOIN visit_gift_items vgi ON v.visit_id = vgi.visit_id
         JOIN promotional_items g ON vgi.gift_id = g.gift_id
         JOIN mpo_users u ON v.mpo_id = u.mpo_id
         JOIN doctors d ON v.doctor_id = d.doctor_id
         WHERE (:filter_mpo_id IS NULL OR v.mpo_id = :filter_mpo_id)
         GROUP BY v.visit_id, TO_CHAR(v.visit_date, 'YYYY-MM-DD'), u.mpo_id,
                  u.sap_employee_code, u.full_name, d.doctor_id, d.title,
                  d.full_name, d.specialty, v.gift_image_url, v.created_at
         ORDER BY v.created_at DESC
         FETCH FIRST 50 ROWS ONLY`,
        { filter_mpo_id: { val: filterMpoId, type: oracledb.NUMBER } }
      );

      res.json({
        success: true,
        mpo_summary: mpoSummaryResult.rows,
        item_breakdown: itemBreakdownResult.rows,
        recent_distributions: distributionsResult.rows,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Failed to load gift distribution report',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

export default router;