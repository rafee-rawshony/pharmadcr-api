import express from 'express';
import { getConnection } from '../config/db.js';
import { authenticateToken } from '../middleware/authMiddleware.js';

const router = express.Router();

// Generate realistic SAP document number (e.g., SAP-DCR-20261211-4821)
function generateSapDocNumber(prefix) {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randPart = Math.floor(1000 + Math.random() * 9000);
  return `SAP-${prefix}-${datePart}-${randPart}`;
}

// POST /api/v1/sap/sync-pending - Simulate syncing pending visits & prescriptions to SAP
router.post('/sync-pending', authenticateToken, async (req, res) => {
  let connection;

  try {
    connection = await getConnection();

    // 1. Find all PENDING visits
    const pendingVisits = await connection.execute(
      `SELECT visit_id FROM visit_logs WHERE sap_sync_status = 'PENDING'`
    );

    const syncedVisits = [];
    for (const row of pendingVisits.rows) {
      const sapDocNo = generateSapDocNumber('DCR');

      await connection.execute(
        `UPDATE visit_logs
         SET sap_sync_status = 'SYNCED',
             sap_doc_number = :sap_doc_number,
             sap_error_message = NULL
         WHERE visit_id = :visit_id`,
        { sap_doc_number: sapDocNo, visit_id: row.VISIT_ID },
        { autoCommit: false }
      );

      syncedVisits.push({ visit_id: row.VISIT_ID, sap_doc_number: sapDocNo });
    }

    // 2. Find all PENDING prescriptions
    const pendingRx = await connection.execute(
      `SELECT prescription_id FROM prescription_captures WHERE sap_sync_status = 'PENDING'`
    );

    const syncedPrescriptions = [];
    for (const row of pendingRx.rows) {
      const sapDocNo = generateSapDocNumber('RX');

      await connection.execute(
        `UPDATE prescription_captures
         SET sap_sync_status = 'SYNCED',
             sap_doc_number = :sap_doc_number
         WHERE prescription_id = :prescription_id`,
        { sap_doc_number: sapDocNo, prescription_id: row.PRESCRIPTION_ID },
        { autoCommit: false }
      );

      syncedPrescriptions.push({
        prescription_id: row.PRESCRIPTION_ID,
        sap_doc_number: sapDocNo,
      });
    }

    await connection.commit();

    res.json({
      success: true,
      message: 'SAP synchronization completed',
      synced_visits_count: syncedVisits.length,
      synced_prescriptions_count: syncedPrescriptions.length,
      synced_visits: syncedVisits,
      synced_prescriptions: syncedPrescriptions,
    });
  } catch (error) {
    if (connection) {
      await connection.rollback();
    }
    res.status(500).json({
      success: false,
      message: 'SAP synchronization failed',
      error: error.message,
    });
  } finally {
    if (connection) {
      await connection.close();
    }
  }
});

// GET /api/v1/sap/status - View overall SAP sync queue counts
router.get('/status', authenticateToken, async (req, res) => {
  let connection;

  try {
    connection = await getConnection();

    const visitsStatus = await connection.execute(
      `SELECT sap_sync_status, COUNT(*) AS total
       FROM visit_logs
       GROUP BY sap_sync_status`
    );

    const rxStatus = await connection.execute(
      `SELECT sap_sync_status, COUNT(*) AS total
       FROM prescription_captures
       GROUP BY sap_sync_status`
    );

    res.json({
      success: true,
      visits_sync_summary: visitsStatus.rows,
      prescriptions_sync_summary: rxStatus.rows,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch SAP sync status',
      error: error.message,
    });
  } finally {
    if (connection) {
      await connection.close();
    }
  }
});

export default router;