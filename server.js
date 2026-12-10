import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { getConnection } from './src/config/db.js';

dotenv.config();
const app = express();

app.use(cors());
app.use(express.json());

app.get('/api/v1/health', async (req, res) => {
  let connection;
  try {
    connection = await getConnection();
    const result = await connection.execute(
      `SELECT doctor_id, title, full_name, specialty FROM doctors`
    );
    res.json({
      status: 'OK',
      message: 'Connected to Oracle Autonomous Database 26ai',
      doctors_count: result.rows.length,
      sample_doctors: result.rows,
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