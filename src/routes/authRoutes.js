import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import oracledb from 'oracledb';
import { getConnection, closeConnection } from '../config/db.js';
import { authenticateToken, authorizeRoles } from '../middleware/authMiddleware.js';

const router = express.Router();

const VALID_ROLES = ['MPO', 'MANAGER', 'ADMIN'];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// ============================================================================
// 1. POST /api/v1/auth/login
//    Authenticate user and issue 30-day JWT token with role & password status
// ============================================================================
router.post('/login', async (req, res) => {
  const { username, password } = req.body || {};

  if (!isNonEmptyString(username) || typeof password !== 'string' || !password) {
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

    // Fetch user credentials, role, territory, and assigned manager info
    const result = await connection.execute(
      `SELECT u.mpo_id, u.sap_employee_code, u.full_name, u.mobile, u.email,
              u.password_hash, u.role, u.territory_id, u.manager_id, u.is_active,
              u.must_change_password,
              t.territory_name, t.area_name, t.region_name,
              mgr.full_name AS manager_name
       FROM mpo_users u
       LEFT JOIN territories t ON u.territory_id = t.territory_id
       LEFT JOIN mpo_users mgr ON u.manager_id = mgr.mpo_id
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

    // Block MPO role from logging into the Web Portal
    const clientType = String(
      req.body?.client_type || req.headers['x-client-type'] || 'APP'
    )
      .trim()
      .toUpperCase();

    if (clientType === 'WEB' && user.ROLE === 'MPO') {
      return res.status(403).json({
        success: false,
        message: 'Access denied. MPO accounts can only log in from the mobile app.',
      });
    }

    // Sign JWT containing identity, role, and territory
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
        must_change_password: user.MUST_CHANGE_PASSWORD === 1,
        manager_id: user.MANAGER_ID,
        manager_name: user.MANAGER_NAME,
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

// ============================================================================
// 1B. GET /api/v1/auth/me
//     Return current authenticated user profile
// ============================================================================
router.get('/me', authenticateToken, async (req, res) => {
  const { mpo_id } = req.user;
  let connection;
  try {
    connection = await getConnection();
    const result = await connection.execute(
      `SELECT u.mpo_id, u.sap_employee_code AS username, u.full_name, u.mobile,
              u.email, u.role, u.must_change_password, u.is_active,
              u.manager_id, u.territory_id, t.territory_name, t.area_name, t.region_name
       FROM mpo_users u
       LEFT JOIN territories t ON u.territory_id = t.territory_id
       WHERE u.mpo_id = :mpo_id`,
      { mpo_id }
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    res.json({ success: true, user: result.rows[0] });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  } finally {
    await closeConnection(connection);
  }
});

// ============================================================================
// 2. POST /api/v1/auth/admin/users
//    Administrator creates a new MPO / MANAGER / ADMIN account
// ============================================================================
router.post('/admin/users', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  const {
    username,
    sap_employee_code,
    temporary_password,
    password,
    full_name,
    role = 'MPO',
    territory_id,
    manager_id,
    mobile,
    email,
  } = req.body || {};

  const empCode = isNonEmptyString(sap_employee_code)
    ? sap_employee_code.trim().toUpperCase()
    : isNonEmptyString(username)
      ? username.trim().toUpperCase()
      : '';

  const rawPassword =
    typeof temporary_password === 'string' && temporary_password
      ? temporary_password
      : typeof password === 'string'
        ? password
        : '';

  if (!empCode || !isNonEmptyString(full_name) || !isNonEmptyString(mobile) || !rawPassword) {
    return res.status(400).json({
      success: false,
      message: 'Employee username (sap_employee_code), full_name, mobile, and temporary_password are required',
    });
  }

  if (rawPassword.length < 6) {
    return res.status(400).json({
      success: false,
      message: 'Temporary password must be at least 6 characters long',
    });
  }

  const normalizedRole = typeof role === 'string' ? role.trim().toUpperCase() : '';
  if (!VALID_ROLES.includes(normalizedRole)) {
    return res.status(400).json({
      success: false,
      message: `Invalid role. Allowed: ${VALID_ROLES.join(', ')}`,
    });
  }

  const parsedTerritoryId =
    territory_id === undefined || territory_id === null || territory_id === ''
      ? null
      : Number(territory_id);

  if (parsedTerritoryId !== null && (!Number.isInteger(parsedTerritoryId) || parsedTerritoryId <= 0)) {
    return res.status(400).json({
      success: false,
      message: 'territory_id must be a positive integer',
    });
  }

  if ((normalizedRole === 'MPO' || normalizedRole === 'MANAGER') && parsedTerritoryId === null) {
    return res.status(400).json({
      success: false,
      message: `territory_id is required when creating a ${normalizedRole} account`,
    });
  }

  const parsedManagerId =
    manager_id === undefined || manager_id === null || manager_id === ''
      ? null
      : Number(manager_id);

  if (parsedManagerId !== null && (!Number.isInteger(parsedManagerId) || parsedManagerId <= 0)) {
    return res.status(400).json({
      success: false,
      message: 'manager_id must be a positive integer',
    });
  }

  let connection;
  try {
    connection = await getConnection();

    // Ensure username / employee code is unique
    const existing = await connection.execute(
      `SELECT mpo_id FROM mpo_users WHERE UPPER(sap_employee_code) = UPPER(:emp_code)`,
      { emp_code: empCode }
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({
        success: false,
        message: `User with username ${empCode} already exists`,
      });
    }

    // Ensure mobile number is unique
    const existingMobile = await connection.execute(
      `SELECT mpo_id FROM mpo_users WHERE mobile = :mobile`,
      { mobile: mobile.trim() }
    );

    if (existingMobile.rows.length > 0) {
      return res.status(409).json({
        success: false,
        message: `Mobile number ${mobile.trim()} is already registered to another user`,
      });
    }

    // Verify territory exists if provided
    if (parsedTerritoryId !== null) {
      const territoryCheck = await connection.execute(
        `SELECT territory_id FROM territories WHERE territory_id = :territory_id`,
        { territory_id: parsedTerritoryId }
      );
      if (territoryCheck.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: `Territory ID ${parsedTerritoryId} not found`,
        });
      }
    }

    // Verify manager exists and has MANAGER or ADMIN role if manager_id is provided
    if (parsedManagerId !== null) {
      const mgrCheck = await connection.execute(
        `SELECT role FROM mpo_users WHERE mpo_id = :manager_id`,
        { manager_id: parsedManagerId }
      );
      if (mgrCheck.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: `Manager ID ${parsedManagerId} not found`,
        });
      }
      if (!['MANAGER', 'ADMIN'].includes(mgrCheck.rows[0].ROLE)) {
        return res.status(400).json({
          success: false,
          message: 'Assigned manager_id must belong to a MANAGER or ADMIN user',
        });
      }
    }

    const passwordHash = await bcrypt.hash(rawPassword, 10);

    // Insert new user with must_change_password = 1
    const insertResult = await connection.execute(
      `INSERT INTO mpo_users (
         sap_employee_code, full_name, mobile, email,
         password_hash, role, territory_id, manager_id, is_active, must_change_password
       ) VALUES (
         :emp_code, :full_name, :mobile, :email,
         :password_hash, :role, :territory_id, :manager_id, 1, 1
       ) RETURNING mpo_id INTO :out_mpo_id`,
      {
        emp_code: empCode,
        full_name: full_name.trim(),
        mobile: mobile.trim(),
        email: isNonEmptyString(email) ? email.trim() : null,
        password_hash: passwordHash,
        role: normalizedRole,
        territory_id: parsedTerritoryId,
        manager_id: parsedManagerId,
        out_mpo_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      },
      { autoCommit: true }
    );

    res.status(201).json({
      success: true,
      message: `${normalizedRole} user created successfully. Provide credentials to user for first login.`,
      user: {
        mpo_id: insertResult.outBinds.out_mpo_id[0],
        username: empCode,
        full_name: full_name.trim(),
        mobile: mobile.trim(),
        role: normalizedRole,
        territory_id: parsedTerritoryId,
        manager_id: parsedManagerId,
        must_change_password: true,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to create user',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// ============================================================================
// 3. PATCH /api/v1/auth/admin/users/:mpoId/manager
//    Administrator assigns or updates which Manager supervises an MPO
// ============================================================================
router.patch(
  '/admin/users/:mpoId/manager',
  authenticateToken,
  authorizeRoles('ADMIN'),
  async (req, res) => {
    const mpoId = Number(req.params.mpoId);
    const managerId = Number(req.body?.manager_id);

    if (!Number.isInteger(mpoId) || mpoId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid mpoId parameter' });
    }
    if (!Number.isInteger(managerId) || managerId <= 0) {
      return res.status(400).json({ success: false, message: 'Valid manager_id is required' });
    }

    let connection;
    try {
      connection = await getConnection();

      // Verify target Manager exists
      const mgrCheck = await connection.execute(
        `SELECT role, full_name FROM mpo_users WHERE mpo_id = :manager_id`,
        { manager_id: managerId }
      );
      if (mgrCheck.rows.length === 0 || !['MANAGER', 'ADMIN'].includes(mgrCheck.rows[0].ROLE)) {
        return res.status(400).json({
          success: false,
          message: 'Valid MANAGER or ADMIN user is required for manager_id',
        });
      }

      const updateResult = await connection.execute(
        `UPDATE mpo_users
         SET manager_id = :manager_id
         WHERE mpo_id = :mpo_id AND role = 'MPO'`,
        { manager_id: managerId, mpo_id: mpoId },
        { autoCommit: true }
      );

      if (updateResult.rowsAffected === 0) {
        return res.status(404).json({
          success: false,
          message: 'MPO user not found',
        });
      }

      res.json({
        success: true,
        message: `MPO assigned under manager ${mgrCheck.rows[0].FULL_NAME}`,
        mpo_id: mpoId,
        manager_id: managerId,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Failed to assign manager to MPO',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

// ============================================================================
// 4. GET /api/v1/auth/admin/users
//    List all registered users with their roles, territories, and managers
// ============================================================================
router.get('/admin/users', authenticateToken, authorizeRoles('ADMIN'), async (req, res) => {
  let connection;
  try {
    connection = await getConnection();

    const result = await connection.execute(
      `SELECT u.mpo_id, u.sap_employee_code AS username, u.full_name,
              u.mobile, u.email, u.role, u.territory_id, u.manager_id,
              mgr.full_name AS manager_name,
              u.is_active, u.must_change_password,
              t.territory_name, t.area_name, t.region_name
       FROM mpo_users u
       LEFT JOIN territories t ON u.territory_id = t.territory_id
       LEFT JOIN mpo_users mgr ON u.manager_id = mgr.mpo_id
       ORDER BY u.mpo_id ASC`
    );

    res.json({
      success: true,
      users: result.rows,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch users',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// ============================================================================
// 5. POST /api/v1/auth/change-password
//    Authenticated user updates temporary or existing password
// ============================================================================
router.post('/change-password', authenticateToken, async (req, res) => {
  const { mpo_id } = req.user;
  const { current_password, new_password } = req.body || {};

  if (typeof current_password !== 'string' || !current_password || typeof new_password !== 'string' || !new_password) {
    return res.status(400).json({
      success: false,
      message: 'current_password and new_password are required',
    });
  }

  if (new_password.length < 6) {
    return res.status(400).json({
      success: false,
      message: 'New password must be at least 6 characters long',
    });
  }

  if (current_password === new_password) {
    return res.status(400).json({
      success: false,
      message: 'New password must be different from current password',
    });
  }

  let connection;
  try {
    connection = await getConnection();

    const result = await connection.execute(
      `SELECT password_hash, is_active FROM mpo_users WHERE mpo_id = :mpo_id`,
      { mpo_id }
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User account not found',
      });
    }

    const user = result.rows[0];
    if (user.IS_ACTIVE !== 1) {
      return res.status(403).json({
        success: false,
        message: 'Your account is inactive',
      });
    }

    const isCurrentValid = user.PASSWORD_HASH
      ? await bcrypt.compare(current_password, user.PASSWORD_HASH)
      : false;

    if (!isCurrentValid) {
      return res.status(401).json({
        success: false,
        message: 'Current password is incorrect',
      });
    }

    const newHash = await bcrypt.hash(new_password, 10);

    // Update password hash and clear must_change_password flag
    await connection.execute(
      `UPDATE mpo_users
       SET password_hash = :new_hash,
           must_change_password = 0
       WHERE mpo_id = :mpo_id`,
      { new_hash: newHash, mpo_id },
      { autoCommit: true }
    );

    res.json({
      success: true,
      message: 'Password changed successfully',
      must_change_password: false,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to change password',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

export default router;