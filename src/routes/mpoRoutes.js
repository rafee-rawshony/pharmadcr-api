import express from 'express';
import oracledb from 'oracledb';
import { getConnection, closeConnection, safeRollback } from '../config/db.js';
import { authenticateToken, authorizeRoles } from '../middleware/authMiddleware.js';
import { logActivity } from '../utils/auditLogger.js';

const router = express.Router();

const VALID_DOCTOR_TYPES = ['CORE', 'NON_CORE', 'CATEGORY_A', 'CATEGORY_B', 'CATEGORY_C'];
const VALID_APPROVAL_STATUSES = ['PENDING', 'ACTIVE', 'REJECTED'];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseOptionalDate(value, fieldName) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid date format for ${fieldName}`);
  }
  return parsed;
}

function parseCoordinate(value, min, max) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max) return null;
  return num;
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
         (SELECT COUNT(*) FROM daily_tour_plans
          WHERE mpo_id = :mpo_id AND TRUNC(planned_date) = TRUNC(SYSDATE)) AS today_planned,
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

// POST /api/v1/mpo/doctors - Submit a new doctor request with chamber nameplate photo
router.post('/doctors', authenticateToken, async (req, res) => {
  const { mpo_id, role, territory_id } = req.user;
  const {
    task_id,
    bmdc_reg_no,
    title,
    full_name,
    degree,
    specialty,
    doctor_type = 'NON_CORE',
    dob,
    anniversary_date,
    mobile,
    assistant_name,
    assistant_mobile,
    hospital_name,
    chamber_address,
    chamber_lat,
    chamber_lng,
    visiting_days_hours,
    nameplate_image_url,
  } = req.body || {};

  // Validate required fields
  if (
    !isNonEmptyString(bmdc_reg_no) || !isNonEmptyString(title) || !isNonEmptyString(full_name) ||
    !isNonEmptyString(degree) || !isNonEmptyString(specialty) || !isNonEmptyString(chamber_address)
  ) {
    return res.status(400).json({
      success: false,
      message: 'Required doctor fields are missing',
    });
  }

  if (!isNonEmptyString(nameplate_image_url)) {
    return res.status(400).json({
      success: false,
      message: 'Doctor chamber nameplate photo (nameplate_image_url) is required',
    });
  }

  const parsedLat = parseCoordinate(chamber_lat, -90, 90);
  const parsedLng = parseCoordinate(chamber_lng, -180, 180);
  if (parsedLat === null || parsedLng === null) {
    return res.status(400).json({
      success: false,
      message: 'Valid chamber GPS coordinates (chamber_lat, chamber_lng) are required',
    });
  }

  const normalizedType = typeof doctor_type === 'string' ? doctor_type.trim().toUpperCase() : '';
  if (!VALID_DOCTOR_TYPES.includes(normalizedType)) {
    return res.status(400).json({
      success: false,
      message: `Invalid doctor_type. Allowed: ${VALID_DOCTOR_TYPES.join(', ')}`,
    });
  }

  let parsedDob = null;
  let parsedAnniversary = null;
  try {
    parsedDob = parseOptionalDate(dob, 'dob');
    parsedAnniversary = parseOptionalDate(anniversary_date, 'anniversary_date');
  } catch (dateErr) {
    return res.status(400).json({
      success: false,
      message: dateErr.message,
    });
  }

  let connection;
  try {
    connection = await getConnection();

    // Prevent duplicate BMDC registration number
    const existing = await connection.execute(
      `SELECT doctor_id FROM doctors WHERE UPPER(bmdc_reg_no) = UPPER(:bmdc_reg_no)`,
      { bmdc_reg_no: bmdc_reg_no.trim() }
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'A doctor with this BMDC registration number already exists',
      });
    }

    // Insert doctor as PENDING and return generated doctor_id
    const insertResult = await connection.execute(
      `INSERT INTO doctors (
         bmdc_reg_no, title, full_name, degree, specialty, doctor_type,
         dob, anniversary_date, mobile, assistant_name, assistant_mobile,
         hospital_name, chamber_address, chamber_lat, chamber_lng,
         visiting_days_hours, nameplate_image_url, territory_id,
         approval_status, created_by_mpo_id
       ) VALUES (
         :bmdc_reg_no, :title, :full_name, :degree, :specialty, :doctor_type,
         :dob, :anniversary_date, :mobile, :assistant_name, :assistant_mobile,
         :hospital_name, :chamber_address, :chamber_lat, :chamber_lng,
         :visiting_days_hours, :nameplate_image_url, :territory_id,
         'PENDING', :created_by_mpo_id
       ) RETURNING doctor_id INTO :out_doctor_id`,
      {
        bmdc_reg_no: bmdc_reg_no.trim().toUpperCase(),
        title: title.trim(),
        full_name: full_name.trim(),
        degree: degree.trim(),
        specialty: specialty.trim(),
        doctor_type: normalizedType,
        dob: parsedDob,
        anniversary_date: parsedAnniversary,
        mobile: mobile || null,
        assistant_name: assistant_name || null,
        assistant_mobile: assistant_mobile || null,
        hospital_name: hospital_name || null,
        chamber_address: chamber_address.trim(),
        chamber_lat: parsedLat,
        chamber_lng: parsedLng,
        visiting_days_hours: visiting_days_hours || null,
        nameplate_image_url: nameplate_image_url.trim(),
        territory_id: territory_id ?? 1,
        created_by_mpo_id: mpo_id,
        out_doctor_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      },
      { autoCommit: false }
    );

    const newDoctorId = insertResult.outBinds.out_doctor_id[0];

    if (task_id) {
      await connection.execute(
        `UPDATE doctor_discovery_tasks
         SET status = 'COMPLETED',
             created_doctor_id = :doctor_id,
             completed_at = SYSTIMESTAMP
         WHERE task_id = :task_id
           AND mpo_id = :mpo_id`,
        {
          doctor_id: newDoctorId,
          task_id: Number(task_id),
          mpo_id,
        },
        { autoCommit: false }
      );
    }

    const doctorName = `${title.trim()} ${full_name.trim()}`.trim();

    await logActivity({
      conn: connection,
      actorId: mpo_id,
      actorRole: role,
      sourcePlatform: 'APP',
      actionType: 'NEW_DOCTOR_REQUEST',
      entityType: 'DOCTOR',
      entityId: newDoctorId,
      territoryId: territory_id ?? 1,
      description: `Submitted Doctor Enlistment request for ${doctorName}`,
    });

    await connection.commit();

    res.status(201).json({
      success: true,
      message: 'New doctor request submitted for approval',
      doctor_id: newDoctorId,
      approval_status: 'PENDING',
    });
  } catch (error) {
    await safeRollback(connection);
    res.status(500).json({
      success: false,
      message: 'Failed to submit doctor request',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// GET /api/v1/mpo/doctors - List doctors submitted by this MPO along with approval status & rejection_reason
router.get('/doctors', authenticateToken, async (req, res) => {
  const { mpo_id } = req.user;
  let connection;

  try {
    connection = await getConnection();
    const result = await connection.execute(
      `SELECT doctor_id, bmdc_reg_no, title, full_name, degree, specialty,
              doctor_type, chamber_address, nameplate_image_url,
              approval_status, rejection_reason,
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

    const rawStatus = req.body?.approval_status;
    const status = typeof rawStatus === 'string' ? rawStatus.trim().toUpperCase() : '';

    if (!VALID_APPROVAL_STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid approval_status. Allowed: ${VALID_APPROVAL_STATUSES.join(', ')}`,
      });
    }

    let connection;
    try {
      connection = await getConnection();

      const result = await connection.execute(
        `UPDATE doctors
         SET approval_status = :status, updated_at = SYSTIMESTAMP
         WHERE doctor_id = :doctor_id`,
        { status, doctor_id: doctorId },
        { autoCommit: true }
      );

      if (result.rowsAffected === 0) {
        return res.status(404).json({
          success: false,
          message: 'Doctor not found',
        });
      }

      res.json({
        success: true,
        message: `Doctor status updated to ${status}`,
        doctor_id: doctorId,
        approval_status: status,
      });
    } catch (error) {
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