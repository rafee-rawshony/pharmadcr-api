import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { getConnection } from './src/config/db.js';
import authRoutes from './src/routes/authRoutes.js';
import syncRoutes from './src/routes/syncRoutes.js';
import mpoRoutes from './src/routes/mpoRoutes.js';
import sapRoutes from './src/routes/sapRoutes.js';

dotenv.config();
const app = express();

app.use(cors());
app.use(express.json());

// Root route
app.get('/', (req, res) => {
  res.json({
    status: 'OK',
    service: 'PharmaDCR API Server',
  });
});

// API routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/sync', syncRoutes);
app.use('/api/v1/mpo', mpoRoutes);
app.use('/api/v1/sap', sapRoutes);

// Health check route (used by Render & Keep-Alive monitor)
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
    if (connection) {
      await connection.close();
    }
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});