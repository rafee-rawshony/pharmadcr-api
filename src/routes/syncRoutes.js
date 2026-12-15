import express from 'express';
import multer from 'multer';
import path from 'path';
import { v2 as cloudinary } from 'cloudinary';
import 'dotenv/config';
import { getConnection, closeConnection, safeRollback } from '../config/db.js';
import { authenticateToken } from '../middleware/authMiddleware.js';
import { logActivity, AUDIT_ACTIONS } from '../utils/auditLogger.js';

const router = express.Router();

const VALID_VISIT_SHIFTS = ['MORNING', 'EVENING'];

// Configure Cloudinary using environment variables
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Cloudinary folder mapping by image category
const IMAGE_FOLDERS = {
  prescription: 'pharmadcr/prescriptions',
  gift: 'pharmadcr/gifts',
  nameplate: 'pharmadcr/nameplates',
};

// Helper: Parse date strings safely
function parseDateValue(value, fieldName, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`${fieldName} is required`);
    return null;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid date for ${fieldName}`);
  }
  return parsed;
}

// Helper: Convert optional numeric fields cleanly
function toNullableNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

// Helper: Validate non-empty strings
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// Helper: Normalize and validate optional visit_shift ('MORNING' | 'EVENING')
function parseVisitShift(value) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return null;
  }
  const normalized = String(value).trim().toUpperCase();
  if (!VALID_VISIT_SHIFTS.includes(normalized)) {
    throw new Error(`Invalid visit_shift. Allowed values: ${VALID_VISIT_SHIFTS.join(', ')}`);
  }
  return normalized;
}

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

// Store uploaded file temporarily in memory buffer (max 5MB, JPG/PNG/WEBP only)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedExt = /^\.(jpeg|jpg|png|webp)$/;
    const allowedMime = /^image\/(jpeg|jpg|png|webp)$/;
    const isExtValid = allowedExt.test(path.extname(file.originalname).toLowerCase());
    const isMimeValid = allowedMime.test(file.mimetype.toLowerCase());
    if (isExtValid && isMimeValid) {
      cb(null, true);
    } else {
      const err = new Error('Only JPG, PNG, or WEBP images are allowed');
      err.statusCode = 400;
      cb(err);
    }
  },
});

// Helper: Stream image buffer directly to Cloudinary
function uploadToCloudinary(fileBuffer, folderName = 'pharmadcr/prescriptions') {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: folderName,
        resource_type: 'image',
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );
    stream.end(fileBuffer);
  });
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
                d.doctor_type, d.mobile, d.assistant_name, d.assistant_mobile,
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
                d.doctor_type, d.mobile, d.assistant_name, d.assistant_mobile,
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
                d.doctor_type, d.mobile, d.assistant_name, d.assistant_mobile,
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

    const doctors = doctorsResult.rows.map((row) => ({
      ...row,
      territory_id: row.TERRITORY_ID ?? row.territory_id ?? null,
      territory_name: row.TERRITORY_NAME ?? row.territory_name ?? null,
      area_name: row.AREA_NAME ?? row.area_name ?? null,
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

    const activeCallPlan = callPlanResult.rows;

    res.json({
      success: true,
      synced_at: new Date().toISOString(),
      data: {
        doctors,
        products: productsResult.rows,
        sample_stocks: stockResult.rows,
        gift_items: giftItemsResult.rows,
        active_call_plan: activeCallPlan,
        today_tour_plan: activeCallPlan,
        doctor_tasks: doctorTasksResult.rows,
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
  const { mpo_id, role, territory_id } = req.user;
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
        if (!visit || typeof visit !== 'object') {
          throw new Error('Visit item must be an object');
        }
        if (!visit.visit_id) {
          throw new Error('visit_id is required');
        }
        if (!visit.doctor_id) {
          throw new Error('doctor_id is required');
        }

        // Idempotency check: Skip if visit_id was already synced
        const existing = await connection.execute(
          `SELECT COUNT(*) AS cnt FROM visit_logs WHERE visit_id = :visit_id`,
          { visit_id: visit.visit_id }
        );

        if (existing.rows[0].CNT > 0) {
          syncedIds.push(visit.visit_id);
          continue;
        }

        const visitDateObj = parseDateValue(visit.visit_date, 'visit_date', true);
        const visitShift = parseVisitShift(visit.visit_shift);
        const checkInObj = parseDateValue(visit.check_in_time, 'check_in_time') || visitDateObj || new Date();
        const checkOutObj = parseDateValue(visit.check_out_time, 'check_out_time') || checkInObj;
        const checkInLat = toNullableNumber(visit.check_in_lat) ?? 0;
        const checkInLng = toNullableNumber(visit.check_in_lng) ?? 0;

        // Resolve active call plan ID when client omits plan_id
        let resolvedPlanId =
          visit.plan_id !== undefined && visit.plan_id !== null && visit.plan_id !== ''
            ? Number(visit.plan_id)
            : null;

        if (!Number.isInteger(resolvedPlanId) || resolvedPlanId <= 0) {
          const activePlanRes = await connection.execute(
            `SELECT plan_id
             FROM daily_tour_plans
             WHERE mpo_id = :mpo_id
               AND doctor_id = :doctor_id
               AND UPPER(status) IN ('PENDING', 'PLANNED')
             ORDER BY planned_date DESC, plan_id DESC
             FETCH FIRST 1 ROW ONLY`,
            { mpo_id, doctor_id: visit.doctor_id }
          );
          resolvedPlanId = activePlanRes.rows[0]?.PLAN_ID ?? null;
        }

        // Insert main visit log with visit_shift, linked plan_id, GPS coordinates, and gift photo
        await connection.execute(
          `INSERT INTO visit_logs (
             visit_id, mpo_id, doctor_id, plan_id, visit_date, visit_shift,
             check_in_time, check_out_time, check_in_lat, check_in_lng,
             distance_meters, remarks, gift_image_url, sap_sync_status
           ) VALUES (
             :visit_id, :mpo_id, :doctor_id, :plan_id, :visit_date, :visit_shift,
             :check_in_time, :check_out_time, :check_in_lat, :check_in_lng,
             :distance_meters, :remarks, :gift_image_url, 'PENDING'
           )`,
          {
            visit_id: visit.visit_id,
            mpo_id,
            doctor_id: visit.doctor_id,
            plan_id: resolvedPlanId,
            visit_date: visitDateObj,
            visit_shift: visitShift,
            check_in_time: checkInObj,
            check_out_time: checkOutObj,
            check_in_lat: checkInLat,
            check_in_lng: checkInLng,
            distance_meters: toNullableNumber(visit.distance_meters),
            remarks: visit.remarks || null,
            gift_image_url: isNonEmptyString(visit.gift_image_url)
              ? visit.gift_image_url.trim()
              : null,
          },
          { autoCommit: false }
        );

        // Insert detailed medicines and deduct sample stock
        if (Array.isArray(visit.items)) {
          for (const item of visit.items) {
            if (!item?.product_id) {
              throw new Error('Visit item product_id is required');
            }
            const sampleQty = Math.max(0, Number(item.sample_qty_given) || 0);

            await connection.execute(
              `INSERT INTO visit_items (
                 visit_id, product_id, is_detailed, sample_qty_given, gift_item_name
               ) VALUES (
                 :visit_id, :product_id, :is_detailed, :sample_qty_given, :gift_item_name
               )`,
              {
                visit_id: visit.visit_id,
                product_id: item.product_id,
                is_detailed: item.is_detailed ? 1 : 0,
                sample_qty_given: sampleQty,
                gift_item_name: item.gift_item_name || null,
              },
              { autoCommit: false }
            );

            if (sampleQty > 0) {
              await connection.execute(
                `UPDATE mpo_sample_stocks
                 SET available_qty = GREATEST(0, available_qty - :qty)
                 WHERE mpo_id = :mpo_id AND product_id = :product_id`,
                {
                  qty: sampleQty,
                  mpo_id,
                  product_id: item.product_id,
                },
                { autoCommit: false }
              );
            }
          }
        }

        // Insert selected promotional/gift items (ignore blank or 0-qty items)
        if (Array.isArray(visit.gift_items)) {
          for (const gift of visit.gift_items) {
            if (!gift || typeof gift !== 'object') continue;

            const qtyGiven = Number(gift.qty_given);
            if (!Number.isFinite(qtyGiven) || qtyGiven <= 0) {
              continue; // Skip items left blank or 0 by MPO
            }

            const giftId = Number(gift.gift_id);
            if (!Number.isInteger(giftId) || giftId <= 0) {
              throw new Error('Valid gift_id is required when qty_given > 0');
            }

            const wholeQty = Math.floor(qtyGiven);

            await connection.execute(
              `INSERT INTO visit_gift_items (
                 visit_id, gift_id, qty_given
               ) VALUES (
                 :visit_id, :gift_id, :qty_given
               )`,
              {
                visit_id: visit.visit_id,
                gift_id: giftId,
                qty_given: wholeQty,
              },
              { autoCommit: false }
            );

            await connection.execute(
              `UPDATE mpo_gift_stocks
               SET available_qty = GREATEST(0, available_qty - :qty),
                   updated_at = SYSTIMESTAMP
               WHERE mpo_id = :mpo_id AND gift_id = :gift_id`,
              {
                qty: wholeQty,
                mpo_id,
                gift_id: giftId,
              },
              { autoCommit: false }
            );
          }
        }

        // Immediately mark matching active call plan rows as VISITED
        await connection.execute(
          `UPDATE daily_tour_plans
           SET status = 'VISITED'
           WHERE mpo_id = :mpoId
             AND (
               plan_id = :planId
               OR (doctor_id = :doctorId AND UPPER(status) IN ('PENDING', 'PLANNED'))
             )`,
          {
            mpoId: mpo_id,
            planId: resolvedPlanId,
            doctorId: visit.doctor_id,
          },
          { autoCommit: false }
        );

        const doctorName = await getDoctorDisplayName(connection, visit.doctor_id);
        const shiftLabel = visitShift || 'CHAMBER';

        await logActivity({
          conn: connection,
          actorId: mpo_id,
          actorRole: role,
          sourcePlatform: 'APP',
          actionType: AUDIT_ACTIONS.DOCTOR_CALL,
          entityType: 'DOCTOR',
          entityId: visit.doctor_id,
          territoryId: territory_id || null,
          description: `Completed ${shiftLabel} Doctor Call with ${doctorName}`,
        });

        await connection.commit();
        syncedIds.push(visit.visit_id);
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