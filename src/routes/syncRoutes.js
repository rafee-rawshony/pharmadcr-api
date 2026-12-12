import express from 'express';
import multer from 'multer';
import path from 'path';
import { v2 as cloudinary } from 'cloudinary';
import 'dotenv/config';
import { getConnection, closeConnection, safeRollback } from '../config/db.js';
import { authenticateToken } from '../middleware/authMiddleware.js';

const router = express.Router();

// Configure Cloudinary using environment variables
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const IMAGE_FOLDERS = {
  prescription: 'pharmadcr/prescriptions',
  gift: 'pharmadcr/gifts',
  nameplate: 'pharmadcr/nameplates',
};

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

function toNullableNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// Store uploaded file temporarily in memory buffer instead of local disk
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // Max 5MB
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

// Helper function to stream image buffer directly to Cloudinary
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

// GET /api/v1/sync/master-data - Download initial data for offline Room DB
router.get('/master-data', authenticateToken, async (req, res) => {
  const { mpo_id, territory_id } = req.user;
  let connection;

  try {
    connection = await getConnection();

    // Fetch active doctors in MPO's territory
    const doctorsResult = await connection.execute(
      `SELECT doctor_id, bmdc_reg_no, title, full_name, degree, specialty,
              doctor_type, mobile, assistant_name, assistant_mobile,
              hospital_name, chamber_address, chamber_lat, chamber_lng,
              visiting_days_hours, nameplate_image_url
       FROM doctors
       WHERE territory_id = :territory_id
         AND approval_status = 'ACTIVE'
       ORDER BY full_name ASC`,
      { territory_id }
    );

    // Fetch all active brand medicines for offline search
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

    // Fetch full list of active promotional/gift items with MPO's available stock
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

    // Fetch today's tour plan
    const tourPlanResult = await connection.execute(
      `SELECT tp.plan_id, tp.doctor_id, TO_CHAR(tp.planned_date, 'YYYY-MM-DD') AS planned_date,
              tp.status, d.title, d.full_name, d.specialty, d.chamber_address
       FROM daily_tour_plans tp
       JOIN doctors d ON tp.doctor_id = d.doctor_id
       WHERE tp.mpo_id = :mpo_id
         AND TRUNC(tp.planned_date) = TRUNC(SYSDATE)`,
      { mpo_id }
    );

    res.json({
      success: true,
      synced_at: new Date().toISOString(),
      data: {
        doctors: doctorsResult.rows,
        products: productsResult.rows,
        sample_stocks: stockResult.rows,
        gift_items: giftItemsResult.rows,
        today_tour_plan: tourPlanResult.rows,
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

// POST /api/v1/sync/visits - Upload offline DCR visits (with Samples, Gift Items & Gift Photo)
router.post('/visits', authenticateToken, async (req, res) => {
  const { mpo_id } = req.user;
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

        // Skip duplicate visit_id
        const existing = await connection.execute(
          `SELECT COUNT(*) AS cnt FROM visit_logs WHERE visit_id = :visit_id`,
          { visit_id: visit.visit_id }
        );

        if (existing.rows[0].CNT > 0) {
          syncedIds.push(visit.visit_id);
          continue;
        }

        const visitDateObj = parseDateValue(visit.visit_date, 'visit_date', true);
        const checkInObj = parseDateValue(visit.check_in_time, 'check_in_time');
        const checkOutObj = parseDateValue(visit.check_out_time, 'check_out_time');

        // Insert main visit log (including optional gift handover photo URL)
        await connection.execute(
          `INSERT INTO visit_logs (
             visit_id, mpo_id, doctor_id, plan_id, visit_date,
             check_in_time, check_out_time, check_in_lat, check_in_lng,
             distance_meters, remarks, gift_image_url, sap_sync_status
           ) VALUES (
             :visit_id, :mpo_id, :doctor_id, :plan_id, :visit_date,
             :check_in_time, :check_out_time, :check_in_lat, :check_in_lng,
             :distance_meters, :remarks, :gift_image_url, 'PENDING'
           )`,
          {
            visit_id: visit.visit_id,
            mpo_id,
            doctor_id: visit.doctor_id,
            plan_id: visit.plan_id ?? null,
            visit_date: visitDateObj,
            check_in_time: checkInObj,
            check_out_time: checkOutObj,
            check_in_lat: toNullableNumber(visit.check_in_lat),
            check_in_lng: toNullableNumber(visit.check_in_lng),
            distance_meters: toNullableNumber(visit.distance_meters),
            remarks: visit.remarks || null,
            gift_image_url: isNonEmptyString(visit.gift_image_url)
              ? visit.gift_image_url.trim()
              : null,
          },
          { autoCommit: false }
        );

        // 1. Insert detailed products and deduct sample stock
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

        // 2. Insert selected promotional/gift items (ignore blank or 0-qty items)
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

        // 3. Update tour plan status
        await connection.execute(
          `UPDATE daily_tour_plans
           SET status = 'VISITED'
           WHERE mpo_id = :mpo_id
             AND doctor_id = :doctor_id
             AND TRUNC(planned_date) = TRUNC(:visit_date)`,
          {
            mpo_id,
            doctor_id: visit.doctor_id,
            visit_date: visitDateObj,
          },
          { autoCommit: false }
        );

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

// POST /api/v1/sync/upload-image - Upload prescription, gift, or doctor nameplate photo
router.post('/upload-image', authenticateToken, upload.single('image'), (req, res) =>
  handleImageUpload(req, res)
);

// POST /api/v1/sync/upload-prescription-image - Backward-compatible prescription photo upload
router.post('/upload-prescription-image', authenticateToken, upload.single('image'), (req, res) =>
  handleImageUpload(req, res, 'prescription')
);

// POST /api/v1/sync/prescriptions - Sync selected brand medicines for a doctor
router.post('/prescriptions', authenticateToken, async (req, res) => {
  const { mpo_id } = req.user;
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

        // Skip duplicate prescription_id
        const existing = await connection.execute(
          `SELECT COUNT(*) AS cnt FROM prescription_captures WHERE prescription_id = :prescription_id`,
          { prescription_id: rx.prescription_id }
        );

        if (existing.rows[0].CNT > 0) {
          syncedIds.push(rx.prescription_id);
          continue;
        }

        const captureTimeObj = parseDateValue(rx.capture_time, 'capture_time') || new Date();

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
            image_url: rx.image_url || null,
            capture_time: captureTimeObj,
            capture_lat: toNullableNumber(rx.capture_lat),
            capture_lng: toNullableNumber(rx.capture_lng),
          },
          { autoCommit: false }
        );

        // Save only own brand medicines and their quantities
        if (Array.isArray(rx.items)) {
          for (const item of rx.items) {
            if (!item?.product_id) {
              throw new Error('Prescription item product_id is required');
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