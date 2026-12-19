import express from 'express';
import { getConnection, closeConnection, safeRollback } from '../config/db.js';
import { authenticateToken } from '../middleware/authMiddleware.js';
import { logActivity, AUDIT_ACTIONS } from '../utils/auditLogger.js';
import { fetchReferenceData } from './masterRoutes.js';
import {
  isNonEmptyString,
  normalizeTargetBrands,
  parseStringArray,
  toNullableNumber,
} from '../utils/doctorHelpers.js';
import { IMAGE_FOLDERS, upload, uploadToCloudinary } from '../utils/uploadHelper.js';
import { insertSingleVisit, parseDateValue } from '../utils/visitHelpers.js';

const router = express.Router();

async function getDoctorDisplayName(connection, doctorId) {
  const res = await connection.execute(
    `SELECT title, full_name FROM doctors WHERE doctor_id = :doctor_id`,
    { doctor_id: Number(doctorId) }
  );
  if (res.rows.length === 0) {
    return `Doctor #${doctorId}`;
  }
  const title = String(res.rows[0].TITLE || '').trim();
  const fullName = String(res.rows[0].FULL_NAME || '').trim();
  if (!title) return fullName || `Doctor #${doctorId}`;
  return fullName.toLowerCase().startsWith(title.toLowerCase())
    ? fullName
    : `${title} ${fullName}`.trim();
}

// ============================================================================
// 1. GET /api/v1/sync/master-data
//    Includes LEFT JOIN territories for territory_id, territory_name & area_name
// ============================================================================
router.get('/master-data', authenticateToken, async (req, res) => {
  const { mpo_id, territory_id, role } = req.user;
  let connection;

  try {
    connection = await getConnection();

    // Fetch approved ('ACTIVE') doctors scoped by role
    let doctorsResult;
    if (role === 'ADMIN') {
      doctorsResult = await connection.execute(
        `SELECT d.doctor_id, d.bmdc_reg_no, d.title, d.full_name, d.degree, d.specialty,
                d.doctor_type, d.doctor_class, d.designation, d.is_qualified,
                d.specialize_degrees, d.morning_institute, d.gender, d.religion,
                d.dob_day_month, d.marriage_day_month,
                COALESCE(d.phone_number, d.mobile) AS phone_number,
                d.mobile, d.assistant_name, d.assistant_mobile,
                d.hospital_name, d.chamber_address, d.chamber_lat, d.chamber_lng,
                d.visiting_days_hours, d.nameplate_image_url,
                d.territory_id, t.territory_name, t.area_name
         FROM doctors d
         LEFT JOIN territories t ON d.territory_id = t.territory_id
         WHERE d.approval_status = 'ACTIVE'
         ORDER BY d.full_name ASC`
      );
    } else if (role === 'MANAGER') {
      doctorsResult = await connection.execute(
        `SELECT DISTINCT d.doctor_id, d.bmdc_reg_no, d.title, d.full_name, d.degree, d.specialty,
                d.doctor_type, d.doctor_class, d.designation, d.is_qualified,
                d.specialize_degrees, d.morning_institute, d.gender, d.religion,
                d.dob_day_month, d.marriage_day_month,
                COALESCE(d.phone_number, d.mobile) AS phone_number,
                d.mobile, d.assistant_name, d.assistant_mobile,
                d.hospital_name, d.chamber_address, d.chamber_lat, d.chamber_lng,
                d.visiting_days_hours, d.nameplate_image_url,
                d.territory_id, t.territory_name, t.area_name
         FROM doctors d
         LEFT JOIN territories t ON d.territory_id = t.territory_id
         LEFT JOIN mpo_users creator ON d.created_by_mpo_id = creator.mpo_id
         WHERE d.approval_status = 'ACTIVE'
           AND (
             d.territory_id = :territory_id
             OR creator.manager_id = :mpo_id
             OR UPPER(t.area_name) = (
               SELECT UPPER(t2.area_name)
               FROM mpo_users mgr
               JOIN territories t2 ON mgr.territory_id = t2.territory_id
               WHERE mgr.mpo_id = :mpo_id
             )
           )
         ORDER BY d.full_name ASC`,
        { territory_id: territory_id ?? null, mpo_id }
      );
    } else {
      doctorsResult = await connection.execute(
        `SELECT d.doctor_id, d.bmdc_reg_no, d.title, d.full_name, d.degree, d.specialty,
                d.doctor_type, d.doctor_class, d.designation, d.is_qualified,
                d.specialize_degrees, d.morning_institute, d.gender, d.religion,
                d.dob_day_month, d.marriage_day_month,
                COALESCE(d.phone_number, d.mobile) AS phone_number,
                d.mobile, d.assistant_name, d.assistant_mobile,
                d.hospital_name, d.chamber_address, d.chamber_lat, d.chamber_lng,
                d.visiting_days_hours, d.nameplate_image_url,
                d.territory_id, t.territory_name, t.area_name
         FROM doctors d
         LEFT JOIN territories t ON d.territory_id = t.territory_id
         WHERE d.territory_id = :territory_id
           AND d.approval_status = 'ACTIVE'
         ORDER BY d.full_name ASC`,
        { territory_id }
      );
    }

    const docIds = doctorsResult.rows.map((r) => r.DOCTOR_ID);
    const chambersByDoctorId = new Map();
    if (docIds.length > 0) {
      const chBinds = {};
      const chPlaceholders = docIds.map((id, idx) => {
        const key = `docid${idx}`;
        chBinds[key] = id;
        return `:${key}`;
      });
      const chRes = await connection.execute(
        `SELECT dc.*, t.territory_name
         FROM doctor_chambers dc
         LEFT JOIN territories t ON dc.territory_id = t.territory_id
         WHERE dc.doctor_id IN (${chPlaceholders.join(', ')})
           AND UPPER(dc.status) = 'APPROVED'
         ORDER BY dc.chamber_id ASC`,
        chBinds
      );
      for (const ch of chRes.rows) {
        const list = chambersByDoctorId.get(ch.DOCTOR_ID) || [];
        list.push({
          chamber_id: ch.CHAMBER_ID,
          doctor_id: ch.DOCTOR_ID,
          chamber_type: ch.CHAMBER_TYPE || 'Base/Regular',
          chamber_name: ch.CHAMBER_NAME || null,
          chamber_address: ch.CHAMBER_ADDRESS,
          chamber_phone: ch.CHAMBER_PHONE || null,
          work_location: ch.WORK_LOCATION || null,
          territory_id: ch.TERRITORY_ID ?? null,
          territory_name: ch.TERRITORY_NAME || null,
          visiting_shift: ch.VISITING_SHIFT || null,
          visiting_days: ch.VISITING_DAYS || null,
          patients_per_day: ch.PATIENTS_PER_DAY ?? null,
          chamber_category: ch.CHAMBER_CATEGORY || null,
          target_brands: normalizeTargetBrands(ch.TARGET_BRANDS_JSON),
          chamber_lat: ch.CHAMBER_LAT ?? null,
          chamber_lng: ch.CHAMBER_LNG ?? null,
          nameplate_photo_url: ch.NAMEPLATE_PHOTO_URL || null,
          visiting_card_photo_url: ch.VISITING_CARD_PHOTO_URL || null,
          notes: ch.NOTES || null,
          status: ch.STATUS,
        });
        chambersByDoctorId.set(ch.DOCTOR_ID, list);
      }
    }

    const doctors = doctorsResult.rows.map((row) => ({
      ...row,
      specialize_degrees: parseStringArray(row.SPECIALIZE_DEGREES),
      territory_id: row.TERRITORY_ID ?? row.territory_id ?? null,
      territory_name: row.TERRITORY_NAME ?? row.territory_name ?? null,
      area_name: row.AREA_NAME ?? row.area_name ?? null,
      chambers: chambersByDoctorId.get(row.DOCTOR_ID) || [],
    }));

    // Fetch all active medicines for offline search
    const productsResult = await connection.execute(
      `SELECT product_id, sap_material_code, brand_name, generic_name,
              strength_dosage, therapeutic_class
       FROM products
       WHERE is_active = 1
       ORDER BY brand_name ASC`
    );

    // Fetch MPO's available sample stock
    const stockResult = await connection.execute(
      `SELECT s.product_id, p.sap_material_code, p.brand_name,
              p.strength_dosage, s.allocated_qty, s.available_qty
       FROM mpo_sample_stocks s
       JOIN products p ON s.product_id = p.product_id
       WHERE s.mpo_id = :mpo_id
         AND p.is_active = 1`,
      { mpo_id }
    );

    // Fetch all active promotional/gift items along with MPO's available stock
    const giftItemsResult = await connection.execute(
      `SELECT g.gift_id, g.gift_code, g.gift_name, g.category, g.unit,
              NVL(gs.available_qty, 0) AS available_qty
       FROM promotional_items g
       LEFT JOIN mpo_gift_stocks gs
         ON g.gift_id = gs.gift_id AND gs.mpo_id = :mpo_id
       WHERE g.is_active = 1
       ORDER BY g.gift_id ASC`,
      { mpo_id }
    );

    const callPlanResult = await connection.execute(
      `SELECT tp.plan_id, tp.doctor_id, TO_CHAR(tp.planned_date, 'YYYY-MM-DD') AS planned_date,
              CASE
                WHEN UPPER(tp.status) = 'VISITED'
                  OR EXISTS (
                    SELECT 1
                    FROM visit_logs vl
                    WHERE vl.plan_id = tp.plan_id
                       OR (
                         vl.plan_id IS NULL
                         AND vl.mpo_id = tp.mpo_id
                         AND vl.doctor_id = tp.doctor_id
                         AND TRUNC(vl.visit_date) >= TRUNC(tp.planned_date)
                       )
                  )
                THEN 'VISITED'
                ELSE tp.status
              END AS status,
              tp.call_notes, d.title, d.full_name, d.specialty,
              d.hospital_name, d.chamber_address, d.chamber_lat, d.chamber_lng
       FROM daily_tour_plans tp
       JOIN doctors d ON tp.doctor_id = d.doctor_id
       WHERE tp.mpo_id = :mpo_id
         AND (
           (
             UPPER(tp.status) IN ('PENDING', 'PLANNED')
             AND NOT EXISTS (
               SELECT 1
               FROM visit_logs vl
               WHERE vl.plan_id = tp.plan_id
                  OR (
                    vl.plan_id IS NULL
                    AND vl.mpo_id = tp.mpo_id
                    AND vl.doctor_id = tp.doctor_id
                    AND TRUNC(vl.visit_date) >= TRUNC(tp.planned_date)
                  )
             )
           )
           OR EXISTS (
             SELECT 1
             FROM visit_logs vl
             WHERE TRUNC(vl.visit_date) = TRUNC(SYSDATE)
               AND (
                 vl.plan_id = tp.plan_id
                 OR (
                   vl.plan_id IS NULL
                   AND vl.mpo_id = tp.mpo_id
                   AND vl.doctor_id = tp.doctor_id
                   AND TRUNC(vl.visit_date) >= TRUNC(tp.planned_date)
                 )
               )
           )
         )
       ORDER BY tp.planned_date DESC, tp.plan_id ASC`,
      { mpo_id }
    );

    const doctorTasksResult = await connection.execute(
      `SELECT dt.task_id, dt.target_location, dt.doctor_name_hint, dt.instructions,
              TO_CHAR(dt.due_date, 'YYYY-MM-DD') AS due_date, dt.status,
              mgr.full_name AS assigned_by_manager
       FROM doctor_discovery_tasks dt
       JOIN mpo_users mgr ON dt.manager_id = mgr.mpo_id
       WHERE dt.mpo_id = :mpo_id
         AND dt.status = 'PENDING'
       ORDER BY dt.due_date ASC NULLS LAST, dt.created_at DESC`,
      { mpo_id }
    );

    const [activeCallPlanRes, referenceData] = await Promise.all([
      Promise.resolve(callPlanResult.rows),
      fetchReferenceData(connection),
    ]);

    res.json({
      success: true,
      synced_at: new Date().toISOString(),
      data: {
        doctors,
        products: productsResult.rows,
        sample_stocks: stockResult.rows,
        gift_items: giftItemsResult.rows,
        active_call_plan: activeCallPlanRes,
        today_tour_plan: activeCallPlanRes,
        doctor_tasks: doctorTasksResult.rows,
        morning_institutes: referenceData.morning_institutes,
        territories: referenceData.territories,
        promotional_items: referenceData.promotional_items,
        qualification_reference: referenceData.qualification_reference,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to sync master data',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// ============================================================================
// 2. POST /api/v1/sync/visits
//    Upload offline DCR visits in batch with visit_shift (MORNING/EVENING),
//    GPS check-in, Samples, Gifts & Photo
// ============================================================================
router.post('/visits', authenticateToken, async (req, res) => {
  const { visits } = req.body || {};

  if (!Array.isArray(visits) || visits.length === 0) {
    return res.status(400).json({
      success: false,
      message: 'Visits array is required',
    });
  }

  let connection;
  const syncedIds = [];
  const failedVisits = [];

  try {
    connection = await getConnection();

    for (const visit of visits) {
      try {
        const result = await insertSingleVisit(connection, req.user, visit, {
          sourcePlatform: 'APP',
        });
        syncedIds.push(result.visit_id);
      } catch (visitErr) {
        await safeRollback(connection);
        failedVisits.push({
          visit_id: visit?.visit_id ?? null,
          error: visitErr.message,
        });
      }
    }

    res.json({
      success: true,
      synced_visit_ids: syncedIds,
      failed_visits: failedVisits,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to sync visits',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// Shared image upload handler for prescriptions, gift handovers, and doctor nameplates
async function handleImageUpload(req, res, forcedType = null) {
  if (!req.file) {
    return res.status(400).json({
      success: false,
      message: 'Image file is required',
    });
  }

  if (
    !process.env.CLOUDINARY_CLOUD_NAME ||
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    return res.status(500).json({
      success: false,
      message: 'Cloudinary storage is not configured',
    });
  }

  const rawType = forcedType || req.body?.type || req.query?.type || 'prescription';
  const imageType = typeof rawType === 'string' ? rawType.trim().toLowerCase() : 'prescription';
  const targetFolder = IMAGE_FOLDERS[imageType] || 'pharmadcr/uploads';

  try {
    const uploadResult = await uploadToCloudinary(req.file.buffer, targetFolder);
    res.json({
      success: true,
      type: imageType,
      message: 'Image uploaded to Cloudinary successfully',
      image_url: uploadResult.secure_url,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to upload image to Cloudinary',
      error: error.message,
    });
  }
}

// ============================================================================
// 3. POST /api/v1/sync/upload-image & /upload-prescription-image
//    Upload prescription, gift handover, or doctor chamber nameplate photo
// ============================================================================
router.post('/upload-image', authenticateToken, upload.single('image'), (req, res) =>
  handleImageUpload(req, res)
);

router.post('/upload-prescription-image', authenticateToken, upload.single('image'), (req, res) =>
  handleImageUpload(req, res, 'prescription')
);

// ============================================================================
// 4. POST /api/v1/sync/prescriptions
//    Sync offline prescription captures and tagged medicines in batch
//    Requires a logged visit for the same MPO & Doctor in the active tour cycle
// ============================================================================
router.post('/prescriptions', authenticateToken, async (req, res) => {
  const { mpo_id, role, territory_id } = req.user;
  const { prescriptions } = req.body || {};

  if (!Array.isArray(prescriptions) || prescriptions.length === 0) {
    return res.status(400).json({
      success: false,
      message: 'Prescriptions array is required',
    });
  }

  let connection;
  const syncedIds = [];
  const failedPrescriptions = [];

  try {
    connection = await getConnection();

    for (const rx of prescriptions) {
      try {
        if (!rx || typeof rx !== 'object') {
          throw new Error('Prescription item must be an object');
        }
        if (!rx.prescription_id) {
          throw new Error('prescription_id is required');
        }
        if (!rx.doctor_id) {
          throw new Error('Selected doctor_id is required');
        }

        // Idempotency check: Skip duplicate prescription_id
        const existing = await connection.execute(
          `SELECT COUNT(*) AS cnt FROM prescription_captures WHERE prescription_id = :prescription_id`,
          { prescription_id: rx.prescription_id }
        );

        if (existing.rows[0].CNT > 0) {
          syncedIds.push(rx.prescription_id);
          continue;
        }

        if (!isNonEmptyString(rx.image_url)) {
          throw new Error('image_url is required');
        }

        const captureTimeObj =
          parseDateValue(rx.capture_time ?? rx.capture_date, 'capture_time') || new Date();
        const captureLat = toNullableNumber(rx.capture_lat ?? rx.latitude) ?? 0;
        const captureLng = toNullableNumber(rx.capture_lng ?? rx.longitude) ?? 0;

        // Verify that the MPO logged a visit to this Doctor during the current active tour_plan cycle
        const visitCheck = await connection.execute(
          `SELECT COUNT(*) AS cnt
           FROM visit_logs vl
           WHERE vl.mpo_id = :mpo_id
             AND vl.doctor_id = :doctor_id
             AND TRUNC(vl.visit_date) >= LEAST(
               TRUNC(:capture_time),
               NVL(
                 (SELECT MAX(TRUNC(tp.planned_date))
                  FROM daily_tour_plans tp
                  WHERE tp.mpo_id = :mpo_id),
                 TRUNC(:capture_time)
               )
             ) - 1`,
          {
            mpo_id,
            doctor_id: rx.doctor_id,
            capture_time: captureTimeObj,
          }
        );

        if (visitCheck.rows[0].CNT === 0) {
          throw new Error('Cannot submit Rx capture without a Doctor Call logged in the active call plan cycle');
        }

        // Save prescription header with Cloudinary URL
        await connection.execute(
          `INSERT INTO prescription_captures (
             prescription_id, mpo_id, doctor_id, visit_id, pharmacy_name,
             image_url, capture_time, capture_lat, capture_lng, sap_sync_status
           ) VALUES (
             :prescription_id, :mpo_id, :doctor_id, :visit_id, :pharmacy_name,
             :image_url, :capture_time, :capture_lat, :capture_lng, 'PENDING'
           )`,
          {
            prescription_id: rx.prescription_id,
            mpo_id,
            doctor_id: rx.doctor_id,
            visit_id: rx.visit_id ?? null,
            pharmacy_name: rx.pharmacy_name || null,
            image_url: rx.image_url.trim(),
            capture_time: captureTimeObj,
            capture_lat: captureLat,
            capture_lng: captureLng,
          },
          { autoCommit: false }
        );

        // Save tagged medicines and quantities
        if (Array.isArray(rx.items)) {
          for (const item of rx.items) {
            if (!item?.product_id) {
              throw new Error('Rx item product_id is required');
            }
            const qty = Math.max(1, Number(item.quantity) || 1);

            const itemResult = await connection.execute(
              `INSERT INTO prescription_items (
                 prescription_id, product_id, medicine_name, quantity, is_own_product
               )
               SELECT :prescription_id, product_id,
                      TRIM(brand_name || ' ' || NVL(strength_dosage, '')),
                      :quantity, 1
               FROM products
               WHERE product_id = :product_id`,
              {
                prescription_id: rx.prescription_id,
                quantity: qty,
                product_id: item.product_id,
              },
              { autoCommit: false }
            );

            if (itemResult.rowsAffected === 0) {
              throw new Error(`Product ID ${item.product_id} not found`);
            }
          }
        }

        const doctorName = await getDoctorDisplayName(connection, rx.doctor_id);

        await logActivity({
          conn: connection,
          actorId: mpo_id,
          actorRole: role,
          sourcePlatform: 'APP',
          actionType: AUDIT_ACTIONS.PRESCRIPTION_SUBMITTED,
          entityType: 'DOCTOR',
          entityId: rx.doctor_id,
          territoryId: territory_id || null,
          description: `Submitted Rx capture for ${doctorName}`,
        });

        await connection.commit();
        syncedIds.push(rx.prescription_id);
      } catch (rxErr) {
        await safeRollback(connection);
        failedPrescriptions.push({
          prescription_id: rx?.prescription_id ?? null,
          error: rxErr.message,
        });
      }
    }

    res.json({
      success: true,
      synced_prescription_ids: syncedIds,
      failed_prescriptions: failedPrescriptions,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to sync prescriptions',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

export default router;