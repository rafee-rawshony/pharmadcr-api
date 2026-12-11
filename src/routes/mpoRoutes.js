import express from 'express';
import { getConnection } from '../config/db.js';
import { authenticateToken } from '../middleware/authMiddleware.js';

const router = express.Router();

// GET /api/v1/mpo/dashboard - Summary stats and recent activity for home screen
router.get('/dashboard', authenticateToken, async (req, res) => {
  const { mpo_id } = req.user;
  let connection;

  try {
    connection = await getConnection();

    // Fetch today's counts and remaining sample stock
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
            AND TRUNC(CAST(pc.capture_time AS DATE)) = TRUNC(SYSDATE)) AS today_ziska_meds_count,
         (SELECT NVL(SUM(available_qty), 0) FROM mpo_sample_stocks
          WHERE mpo_id = :mpo_id) AS total_sample_stock
       FROM dual`,
      { mpo_id }
    );

    // Fetch last 5 doctor visits
    const recentVisitsResult = await connection.execute(
      `SELECT v.visit_id,
              TO_CHAR(v.visit_date, 'YYYY-MM-DD') AS visit_date,
              v.check_in_time,
              v.distance_meters,
              v.remarks,
              v.sap_sync_status,
              d.title,
              d.full_name AS doctor_name,
              d.specialty
       FROM visit_logs v
       JOIN doctors d ON v.doctor_id = d.doctor_id
       WHERE v.mpo_id = :mpo_id
       ORDER BY v.created_at DESC
       FETCH FIRST 5 ROWS ONLY`,
      { mpo_id }
    );

    // Fetch last 5 prescriptions with Ziska medicine names and count
    const recentRxResult = await connection.execute(
      `SELECT pc.prescription_id,
              pc.pharmacy_name,
              pc.image_url,
              pc.capture_time,
              pc.sap_sync_status,
              d.title,
              d.full_name AS doctor_name,
              COUNT(pi.rx_item_id) AS ziska_meds_count,
              LISTAGG(pi.medicine_name, ', ') WITHIN GROUP (ORDER BY pi.rx_item_id) AS ziska_medicines
       FROM prescription_captures pc
       JOIN doctors d ON pc.doctor_id = d.doctor_id
       LEFT JOIN prescription_items pi ON pc.prescription_id = pi.prescription_id
       WHERE pc.mpo_id = :mpo_id
       GROUP BY pc.prescription_id, pc.pharmacy_name, pc.image_url, pc.capture_time,
                pc.sap_sync_status, d.title, d.full_name, pc.created_at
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
    if (connection) {
      await connection.close();
    }
  }
});

export default router;