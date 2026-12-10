import express from 'express';
import { getConnection } from '../config/db.js';
import { authenticateToken } from '../middleware/authMiddleware.js';

const router = express.Router();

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

    // Fetch all active medicines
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
      `SELECT tp.doctor_id, TO_CHAR(tp.planned_date, 'YYYY-MM-DD') AS planned_date,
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

export default router;