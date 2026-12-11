import express from 'express';
import multer from 'multer';
import path from 'path';
import { v2 as cloudinary } from 'cloudinary';
import dotenv from 'dotenv';
import { getConnection } from '../config/db.js';
import { authenticateToken } from '../middleware/authMiddleware.js';

dotenv.config();
const router = express.Router();

// Configure Cloudinary using environment variables
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Store uploaded file temporarily in memory buffer instead of local disk
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // Max 5MB
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|webp/;
    const isExtValid = allowed.test(path.extname(file.originalname).toLowerCase());
    const isMimeValid = allowed.test(file.mimetype);
    if (isExtValid && isMimeValid) {
      cb(null, true);
    } else {
      cb(new Error('Only JPG, PNG, or WEBP images are allowed'));
    }
  },
});

// Helper function to stream image buffer directly to Cloudinary
function uploadToCloudinary(fileBuffer) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: 'pharmadcr/prescriptions',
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
              visiting_days_hours
       FROM doctors
       WHERE territory_id = :territory_id
         AND approval_status = 'ACTIVE'
       ORDER BY full_name ASC`,
      { territory_id }
    );

    // Fetch all active Ziska medicines for offline search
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
    if (connection) {
      await connection.close();
    }
  }
});

// POST /api/v1/sync/visits - Upload offline DCR visits in batch
router.post('/visits', authenticateToken, async (req, res) => {
  const { mpo_id } = req.user;
  const { visits } = req.body;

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
        // Skip duplicate visit_id
        const existing = await connection.execute(
          `SELECT COUNT(*) AS cnt FROM visit_logs WHERE visit_id = :visit_id`,
          { visit_id: visit.visit_id }
        );

        if (existing.rows[0].CNT > 0) {
          syncedIds.push(visit.visit_id);
          continue;
        }

        const visitDateObj = new Date(visit.visit_date);
        const checkInObj = visit.check_in_time ? new Date(visit.check_in_time) : null;
        const checkOutObj = visit.check_out_time ? new Date(visit.check_out_time) : null;

        // Insert main visit log
        await connection.execute(
          `INSERT INTO visit_logs (
             visit_id, mpo_id, doctor_id, plan_id, visit_date,
             check_in_time, check_out_time, check_in_lat, check_in_lng,
             distance_meters, remarks, sap_sync_status
           ) VALUES (
             :visit_id, :mpo_id, :doctor_id, :plan_id, :visit_date,
             :check_in_time, :check_out_time, :check_in_lat, :check_in_lng,
             :distance_meters, :remarks, 'PENDING'
           )`,
          {
            visit_id: visit.visit_id,
            mpo_id,
            doctor_id: visit.doctor_id,
            plan_id: visit.plan_id || null,
            visit_date: visitDateObj,
            check_in_time: checkInObj,
            check_out_time: checkOutObj,
            check_in_lat: visit.check_in_lat || null,
            check_in_lng: visit.check_in_lng || null,
            distance_meters: visit.distance_meters || null,
            remarks: visit.remarks || null,
          },
          { autoCommit: false }
        );

        // Insert detailed products and deduct sample stock
        if (Array.isArray(visit.items)) {
          for (const item of visit.items) {
            const sampleQty = Number(item.sample_qty_given) || 0;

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

        // Update tour plan status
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
        await connection.rollback();
        failedVisits.push({
          visit_id: visit.visit_id,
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
    if (connection) {
      await connection.close();
    }
  }
});

// POST /api/v1/sync/upload-prescription-image - Upload photo to Cloudinary
router.post(
  '/upload-prescription-image',
  authenticateToken,
  upload.single('image'),
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'Prescription image file is required',
      });
    }

    try {
      const uploadResult = await uploadToCloudinary(req.file.buffer);
      res.json({
        success: true,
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
);

// POST /api/v1/sync/prescriptions - Sync selected Ziska medicines for a doctor
router.post('/prescriptions', authenticateToken, async (req, res) => {
  const { mpo_id } = req.user;
  const { prescriptions } = req.body;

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

        const captureTimeObj = rx.capture_time ? new Date(rx.capture_time) : new Date();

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
            visit_id: rx.visit_id || null,
            pharmacy_name: rx.pharmacy_name || null,
            image_url: rx.image_url || null,
            capture_time: captureTimeObj,
            capture_lat: rx.capture_lat || null,
            capture_lng: rx.capture_lng || null,
          },
          { autoCommit: false }
        );

        // Save only Ziska medicines and their quantities
        if (Array.isArray(rx.items)) {
          for (const item of rx.items) {
            const qty = Number(item.quantity) || 1;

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
              throw new Error(`Ziska product_id ${item.product_id} not found`);
            }
          }
        }

        await connection.commit();
        syncedIds.push(rx.prescription_id);
      } catch (rxErr) {
        await connection.rollback();
        failedPrescriptions.push({
          prescription_id: rx.prescription_id,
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
    if (connection) {
      await connection.close();
    }
  }
});

export default router;