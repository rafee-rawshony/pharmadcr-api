import express from 'express';
import { getConnection, closeConnection, safeRollback } from '../config/db.js';
import { authenticateToken, authorizeRoles } from '../middleware/authMiddleware.js';
import { logActivity, detectSourcePlatform } from '../utils/auditLogger.js';

const router = express.Router();

// Helper: Validate non-empty strings
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// Helper: Format doctor_type (e.g., 'CATEGORY_A' -> 'A') for frontend display
function formatDoctorCategory(doctorType) {
  if (!doctorType) return null;
  const upper = String(doctorType).trim().toUpperCase();
  if (upper.startsWith('CATEGORY_')) {
    return upper.replace('CATEGORY_', '');
  }
  return upper;
}

// ============================================================================
// Shared Helper: Fetch all PENDING doctor onboarding requests
// Used by both GET /api/v1/doctors/pending and GET /api/v1/manager/dashboard
// ============================================================================
export async function fetchPendingDoctors(connection, requester) {
  const isAdmin = requester.role === 'ADMIN';

  const query = isAdmin
    ? `SELECT d.doctor_id,
              d.title,
              d.full_name,
              d.bmdc_reg_no,
              d.degree,
              d.specialty,
              d.doctor_type,
              d.chamber_address,
              d.chamber_lat,
              d.chamber_lng,
              d.nameplate_image_url,
              d.approval_status,
              TO_CHAR(d.created_at, 'YYYY-MM-DD') AS created_at,
              u.full_name AS submitted_by_name,
              t.territory_name
       FROM doctors d
       LEFT JOIN mpo_users u ON d.created_by_mpo_id = u.mpo_id
       LEFT JOIN territories t ON d.territory_id = t.territory_id
       WHERE d.approval_status = 'PENDING'
       ORDER BY d.created_at DESC`
    : `SELECT d.doctor_id,
              d.title,
              d.full_name,
              d.bmdc_reg_no,
              d.degree,
              d.specialty,
              d.doctor_type,
              d.chamber_address,
              d.chamber_lat,
              d.chamber_lng,
              d.nameplate_image_url,
              d.approval_status,
              TO_CHAR(d.created_at, 'YYYY-MM-DD') AS created_at,
              u.full_name AS submitted_by_name,
              t.territory_name
       FROM doctors d
       LEFT JOIN mpo_users u ON d.created_by_mpo_id = u.mpo_id
       LEFT JOIN territories t ON d.territory_id = t.territory_id
       WHERE d.approval_status = 'PENDING'
         AND (u.manager_id = :manager_id OR d.territory_id = :territory_id)
       ORDER BY d.created_at DESC`;

  const binds = isAdmin
    ? {}
    : {
        manager_id: requester.mpo_id,
        territory_id: requester.territory_id ?? null,
      };

  const result = await connection.execute(query, binds);

  return result.rows.map((row) => {
    const rawName = row.FULL_NAME || '';
    const title = row.TITLE || '';
    const fullName =
      title && !rawName.toLowerCase().startsWith(title.toLowerCase())
        ? `${title} ${rawName}`.trim()
        : rawName;

    return {
      doctor_id: row.DOCTOR_ID,
      full_name: fullName,
      bmdc_reg_no: row.BMDC_REG_NO,
      degree: row.DEGREE,
      specialty: row.SPECIALTY,
      category: formatDoctorCategory(row.DOCTOR_TYPE),
      chamber_address: row.CHAMBER_ADDRESS,
      chamber_lat: row.CHAMBER_LAT,
      chamber_lng: row.CHAMBER_LNG,
      nameplate_image_url: row.NAMEPLATE_IMAGE_URL,
      submitted_by_name: row.SUBMITTED_BY_NAME || null,
      territory_name: row.TERRITORY_NAME || null,
      status: row.APPROVAL_STATUS,
      created_at: row.CREATED_AT,
    };
  });
}

// ============================================================================
// 1. GET /api/v1/doctors/pending
//    List all PENDING doctor onboarding requests (MANAGER or ADMIN only)
// ============================================================================
router.get(
  '/pending',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    let connection;
    try {
      connection = await getConnection();
      const doctors = await fetchPendingDoctors(connection, req.user);

      res.json({
        success: true,
        doctors,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Failed to fetch pending doctors',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

// ============================================================================
// 2. POST /api/v1/doctors/verify
//    Approve ("APPROVED" -> 'ACTIVE') or Reject ("REJECTED") a doctor request
// ============================================================================
router.post(
  '/verify',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    const { doctor_id, action, rejection_reason } = req.body || {};

    const parsedDoctorId = Number(doctor_id);
    if (!Number.isInteger(parsedDoctorId) || parsedDoctorId <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Valid doctor_id is required',
      });
    }

    const normalizedAction = typeof action === 'string' ? action.trim().toUpperCase() : '';
    if (!['APPROVED', 'ACTIVE', 'REJECTED'].includes(normalizedAction)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid action. Allowed values: APPROVED, REJECTED',
      });
    }

    // Map "APPROVED" to 'ACTIVE' so the doctor appears in active territories & sync
    const dbStatus = normalizedAction === 'REJECTED' ? 'REJECTED' : 'ACTIVE';
    const cleanReason =
      dbStatus === 'REJECTED' && isNonEmptyString(rejection_reason)
        ? rejection_reason.trim()
        : null;

    let connection;
    try {
      connection = await getConnection();

      const docRes = await connection.execute(
        `SELECT title, full_name, territory_id FROM doctors WHERE doctor_id = :doctor_id`,
        { doctor_id: parsedDoctorId }
      );

      if (docRes.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'Doctor not found',
        });
      }

      const rawName = String(docRes.rows[0].FULL_NAME || '').trim();
      const rawTitle = String(docRes.rows[0].TITLE || '').trim();
      const doctorName =
        rawTitle && !rawName.toLowerCase().startsWith(rawTitle.toLowerCase())
          ? `${rawTitle} ${rawName}`.trim()
          : rawName || `Doctor #${parsedDoctorId}`;
      const territoryId = docRes.rows[0].TERRITORY_ID || null;
      const actionLabel = dbStatus === 'ACTIVE' ? 'APPROVED' : 'REJECTED';

      await connection.execute(
        `UPDATE doctors
         SET approval_status = :approval_status,
             rejection_reason = :rejection_reason,
             updated_at = SYSTIMESTAMP
         WHERE doctor_id = :doctor_id`,
        {
          approval_status: dbStatus,
          rejection_reason: cleanReason,
          doctor_id: parsedDoctorId,
        },
        { autoCommit: false }
      );

      await logActivity({
        conn: connection,
        actorId: req.user.mpo_id,
        actorRole: req.user.role,
        sourcePlatform: detectSourcePlatform(req, 'APP'),
        actionType: 'DOCTOR_VERIFIED',
        entityType: 'DOCTOR',
        entityId: parsedDoctorId,
        territoryId,
        description: `${actionLabel} Doctor Enlistment for ${doctorName}`,
      });

      await connection.commit();

      res.json({
        success: true,
        message: 'Doctor status updated successfully',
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

export default router;
