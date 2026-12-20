import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { getConnection, closeConnection, closePool } from './src/config/db.js';
import authRoutes from './src/routes/authRoutes.js';
import syncRoutes from './src/routes/syncRoutes.js';
import mpoRoutes from './src/routes/mpoRoutes.js';
import managerRoutes from './src/routes/managerRoutes.js';
import doctorRoutes from './src/routes/doctorRoutes.js';
import adminRoutes from './src/routes/adminRoutes.js';
import logRoutes from './src/routes/logRoutes.js';
import sapRoutes from './src/routes/sapRoutes.js';
import masterRoutes from './src/routes/masterRoutes.js';
import visitRoutes from './src/routes/visitRoutes.js';
import reportRoutes from './src/routes/reportRoutes.js';

const app = express();

// Enable Cross-Origin Resource Sharing & JSON body parsing
app.use(cors());
app.use(express.json());

// ============================================================================
// Root Status Route
// ============================================================================
app.get('/', (req, res) => {
  res.json({
    status: 'OK',
    service: 'PharmaDCR API Server',
  });
});

// ============================================================================
// Versioned REST API Routes
// ============================================================================
app.use('/api/v1/auth', authRoutes);       // Login (with Web MPO block), Password & Profile
app.use('/api/v1/master', masterRoutes);   // Master Reference Data (Morning Institutes, Qualifications, Products, Gifts)
app.use('/api/v1/sync', syncRoutes);       // Offline-First Master Data, Visits, Prescriptions & Images
app.use('/api/v1/visits', visitRoutes);    // Doctor Call Submission & Call Log Queries
app.use('/api/v1/mpo', mpoRoutes);         // MPO Dashboard, Doctor Requests & Gift Reports
app.use('/api/v1/manager', managerRoutes); // Manager Dashboard, Per-MPO Chamber Progress & Tour Plans
app.use('/api/v1/doctors', doctorRoutes);  // Doctor Search, Enlistment, Chambers & Approvals
app.use('/api/v1/admin', adminRoutes);     // Super Admin Territories, Users, Products, Gifts & Stock Allocation
app.use('/api/v1/logs', logRoutes);        // Unified App & Web Activity / Audit Logs
app.use('/api/v1/reports', reportRoutes);  // Rx Calls, MPO-wise & Brand-wise Reports
app.use('/api/v1/sap', sapRoutes);         // ERP / SAP Integration Sync Endpoints

// ============================================================================
// Health Check Route (Used by Render & UptimeRobot Keep-Alive Monitor)
// ============================================================================
app.get('/api/v1/health', async (req, res) => {
  let connection;
  try {
    connection = await getConnection();
    const result = await connection.execute(`SELECT COUNT(*) AS cnt FROM doctors`);
    res.json({
      status: 'OK',
      message: 'Connected to Oracle Autonomous Database 26ai',
      doctors_count: result.rows[0].CNT,
    });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', error: error.message });
  } finally {
    await closeConnection(connection);
  }
});

// ============================================================================
// 404 Handler for Unknown Routes
// ============================================================================
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

// ============================================================================
// Global JSON Error Handler (Multer Uploads, Malformed JSON & Server Errors)
// ============================================================================
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'Uploaded file exceeds the 5MB size limit'
        : err.message;
    return res.status(400).json({ success: false, message });
  }

  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({
      success: false,
      message: 'Invalid JSON request body',
    });
  }

  const statusCode = err.statusCode || 500;
  res.status(statusCode).json({
    success: false,
    message: err.message || 'Internal server error',
  });
});

// ============================================================================
// Start HTTP Server & Handle Graceful Shutdown
// ============================================================================
const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

async function shutdown(signal) {
  console.log(`Received ${signal}, shutting down gracefully...`);
  server.close(async () => {
    await closePool();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));