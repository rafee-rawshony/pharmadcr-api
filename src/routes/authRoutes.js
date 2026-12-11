import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { getConnection, closeConnection } from '../config/db.js';

const router = express.Router();

// POST /api/v1/auth/login
router.post('/login', async (req, res) => {
  const { username, password } = req.body || {};

  if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
    return res.status(400).json({
      success: false,
      message: 'Username (Employee ID) and password are required',
    });
  }

  if (!process.env.JWT_SECRET) {
    return res.status(500).json({
      success: false,
      message: 'Server authentication is not configured',
    });
  }

  let connection;
  try {
    connection = await getConnection();

    const result = await connection.execute(
      `SELECT u.mpo_id, u.sap_employee_code, u.full_name, u.mobile, u.email,
              u.password_hash, u.role, u.territory_id, u.is_active,
              t.territory_name, t.area_name, t.region_name
       FROM mpo_users u
       LEFT JOIN territories t ON u.territory_id = t.territory_id
       WHERE UPPER(u.sap_employee_code) = UPPER(:username)`,
      { username: username.trim() }
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: 'Invalid username or password',
      });
    }

    const user = result.rows[0];

    if (user.IS_ACTIVE !== 1) {
      return res.status(403).json({
        success: false,
        message: 'Your account is inactive. Contact admin.',
      });
    }

    const isPasswordValid = user.PASSWORD_HASH
      ? await bcrypt.compare(password, user.PASSWORD_HASH)
      : false;
    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        message: 'Invalid username or password',
      });
    }

    const token = jwt.sign(
      {
        mpo_id: user.MPO_ID,
        username: user.SAP_EMPLOYEE_CODE,
        role: user.ROLE,
        territory_id: user.TERRITORY_ID,
      },
      process.env.JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.json({
      success: true,
      message: 'Login successful',
      token,
      user: {
        mpo_id: user.MPO_ID,
        username: user.SAP_EMPLOYEE_CODE,
        sap_employee_code: user.SAP_EMPLOYEE_CODE,
        full_name: user.FULL_NAME,
        mobile: user.MOBILE,
        email: user.EMAIL,
        role: user.ROLE,
        territory_id: user.TERRITORY_ID,
        territory_name: user.TERRITORY_NAME,
        area_name: user.AREA_NAME,
        region_name: user.REGION_NAME,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Server error during login',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

export default router;