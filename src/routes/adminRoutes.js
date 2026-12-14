import express from 'express';
import bcrypt from 'bcryptjs';
import oracledb from 'oracledb';
import { getConnection, closeConnection, safeRollback } from '../config/db.js';
import { authenticateToken, authorizeRoles } from '../middleware/authMiddleware.js';
import { logActivity } from '../utils/auditLogger.js';

const router = express.Router();
const OUT_OBJ = { outFormat: oracledb.OUT_FORMAT_OBJECT };

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function generateTerritoryCode(territoryName) {
  const slug = String(territoryName || 'TER')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 12);
  const suffix = Date.now().toString().slice(-4);
  return `TER-${slug || 'ZONE'}-${suffix}`;
}

// All Admin routes are restricted to 'ADMIN' role only
router.use(authenticateToken, authorizeRoles('ADMIN'));

// ============================================================================
// 1. TERRITORY MANAGEMENT & MANAGER ASSIGNMENT
// ============================================================================

// GET /api/v1/admin/territories
router.get('/territories', async (req, res) => {
  let conn;
  try {
    conn = await getConnection();
    const result = await conn.execute(
      `SELECT
         t.territory_id,
         t.sap_territory_code,
         t.territory_name,
         t.area_name,
         t.region_name,
         t.manager_id,
         m.full_name AS manager_name,
         m.sap_employee_code AS manager_code,
         (SELECT COUNT(*) FROM mpo_users u WHERE u.territory_id = t.territory_id AND u.role = 'MPO') AS mpo_count
       FROM territories t
       LEFT JOIN mpo_users m ON t.manager_id = m.mpo_id
       ORDER BY t.region_name, t.area_name, t.territory_name`,
      {},
      OUT_OBJ
    );

    const territories = result.rows.map((r) => ({
      territory_id: r.TERRITORY_ID,
      sap_territory_code: r.SAP_TERRITORY_CODE,
      territory_name: r.TERRITORY_NAME,
      area_name: r.AREA_NAME,
      region_name: r.REGION_NAME,
      manager_id: r.MANAGER_ID,
      manager_name: r.MANAGER_NAME,
      manager_code: r.MANAGER_CODE,
      mpo_count: Number(r.MPO_COUNT || 0),
    }));

    res.json({ success: true, territories });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// POST /api/v1/admin/territories
router.post('/territories', async (req, res) => {
  const { sap_territory_code, territory_name, area_name, region_name, manager_id = null } =
    req.body || {};
  if (!isNonEmptyString(territory_name) || !isNonEmptyString(area_name) || !isNonEmptyString(region_name)) {
    return res.status(400).json({
      success: false,
      message: 'territory_name, area_name, and region_name are required',
    });
  }

  let conn;
  try {
    conn = await getConnection();
    const parsedManagerId = manager_id ? Number(manager_id) : null;
    const territoryCode = isNonEmptyString(sap_territory_code)
      ? sap_territory_code.trim().toUpperCase()
      : generateTerritoryCode(territory_name);

    const insertRes = await conn.execute(
      `INSERT INTO territories (sap_territory_code, territory_name, area_name, region_name, manager_id)
       VALUES (:sap_territory_code, :territory_name, :area_name, :region_name, :manager_id)
       RETURNING territory_id INTO :new_id`,
      {
        sap_territory_code: territoryCode,
        territory_name: territory_name.trim(),
        area_name: area_name.trim(),
        region_name: region_name.trim(),
        manager_id: parsedManagerId,
        new_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      },
      { autoCommit: false }
    );

    const newTerritoryId = insertRes.outBinds.new_id[0];

    if (parsedManagerId) {
      await conn.execute(
        `UPDATE mpo_users SET territory_id = :territoryId WHERE mpo_id = :managerId`,
        { territoryId: newTerritoryId, managerId: parsedManagerId },
        { autoCommit: false }
      );
    }

    await logActivity({
      conn,
      actorId: req.user.mpo_id,
      actorRole: req.user.role,
      sourcePlatform: 'WEB',
      actionType: 'TERRITORY_CREATED',
      entityType: 'TERRITORY',
      entityId: newTerritoryId,
      territoryId: newTerritoryId,
      description: `Created territory "${territory_name.trim()}" (${area_name.trim()}, ${region_name.trim()})`,
    });

    await conn.commit();
    res.status(201).json({
      success: true,
      message: 'Territory created successfully',
      territory_id: newTerritoryId,
      sap_territory_code: territoryCode,
    });
  } catch (err) {
    await safeRollback(conn);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// PUT /api/v1/admin/territories/:territoryId
router.put('/territories/:territoryId', async (req, res) => {
  const territoryId = Number(req.params.territoryId);
  const { sap_territory_code, territory_name, area_name, region_name, manager_id = null } =
    req.body || {};

  if (!Number.isInteger(territoryId) || territoryId <= 0) {
    return res.status(400).json({ success: false, message: 'Invalid territoryId' });
  }

  let conn;
  try {
    conn = await getConnection();
    const parsedManagerId = manager_id ? Number(manager_id) : null;

    const updateRes = await conn.execute(
      `UPDATE territories
       SET sap_territory_code = NVL(:sap_territory_code, sap_territory_code),
           territory_name = NVL(:territory_name, territory_name),
           area_name = NVL(:area_name, area_name),
           region_name = NVL(:region_name, region_name),
           manager_id = :manager_id
       WHERE territory_id = :territoryId`,
      {
        sap_territory_code: isNonEmptyString(sap_territory_code)
          ? sap_territory_code.trim().toUpperCase()
          : null,
        territory_name: territory_name?.trim() || null,
        area_name: area_name?.trim() || null,
        region_name: region_name?.trim() || null,
        manager_id: parsedManagerId,
        territoryId,
      },
      { autoCommit: false }
    );

    if (updateRes.rowsAffected === 0) {
      await safeRollback(conn);
      return res.status(404).json({ success: false, message: 'Territory not found' });
    }

    if (parsedManagerId) {
      await conn.execute(
        `UPDATE mpo_users SET territory_id = :territoryId WHERE mpo_id = :managerId`,
        { territoryId, managerId: parsedManagerId },
        { autoCommit: false }
      );
    }

    await logActivity({
      conn,
      actorId: req.user.mpo_id,
      actorRole: req.user.role,
      sourcePlatform: 'WEB',
      actionType: 'TERRITORY_UPDATED',
      entityType: 'TERRITORY',
      entityId: territoryId,
      territoryId,
      description: `Updated territory #${territoryId} (Manager ID: ${parsedManagerId || 'Unassigned'})`,
    });

    await conn.commit();
    res.json({ success: true, message: 'Territory updated successfully' });
  } catch (err) {
    await safeRollback(conn);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// ============================================================================
// 2. USER, ROLE, MANAGER & TERRITORY HIERARCHY MANAGEMENT
// ============================================================================

// GET /api/v1/admin/users
router.get('/users', async (req, res) => {
  const { role, territory_id, search } = req.query;
  let conn;
  try {
    conn = await getConnection();
    const binds = {};
    const conditions = ['1 = 1'];

    if (role) {
      conditions.push(`u.role = :role`);
      binds.role = String(role).toUpperCase();
    }
    if (territory_id) {
      conditions.push(`u.territory_id = :territoryId`);
      binds.territoryId = Number(territory_id);
    }
    if (search) {
      conditions.push(`(LOWER(u.full_name) LIKE :q OR LOWER(u.sap_employee_code) LIKE :q)`);
      binds.q = `%${String(search).trim().toLowerCase()}%`;
    }

    const result = await conn.execute(
      `SELECT
         u.mpo_id,
         u.sap_employee_code,
         u.full_name,
         u.mobile,
         u.email,
         u.role,
         u.is_active,
         u.must_change_password,
         u.manager_id,
         mgr.full_name AS manager_name,
         u.territory_id,
         t.territory_name,
         t.area_name,
         t.region_name,
         u.created_at
       FROM mpo_users u
       LEFT JOIN mpo_users mgr ON u.manager_id = mgr.mpo_id
       LEFT JOIN territories t ON u.territory_id = t.territory_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY u.role, u.full_name`,
      binds,
      OUT_OBJ
    );

    const users = result.rows.map((u) => ({
      mpo_id: u.MPO_ID,
      username: u.SAP_EMPLOYEE_CODE,
      sap_employee_code: u.SAP_EMPLOYEE_CODE,
      full_name: u.FULL_NAME,
      mobile: u.MOBILE,
      email: u.EMAIL,
      role: u.ROLE,
      is_active: Number(u.IS_ACTIVE),
      must_change_password: Number(u.MUST_CHANGE_PASSWORD || 0),
      manager_id: u.MANAGER_ID,
      manager_name: u.MANAGER_NAME,
      territory_id: u.TERRITORY_ID,
      territory_name: u.TERRITORY_NAME,
      area_name: u.AREA_NAME,
      region_name: u.REGION_NAME,
      created_at: u.CREATED_AT,
    }));

    res.json({ success: true, users });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// POST /api/v1/admin/users
router.post('/users', async (req, res) => {
  const {
    sap_employee_code,
    username,
    password,
    temporary_password,
    full_name,
    mobile,
    email = null,
    role = 'MPO',
    manager_id = null,
    territory_id,
  } = req.body || {};

  const empCode = sap_employee_code || username;
  const rawPassword = password || temporary_password;
  const normalizedRole = String(role).toUpperCase();

  if (!['MPO', 'MANAGER', 'ADMIN'].includes(normalizedRole)) {
    return res.status(400).json({
      success: false,
      message: 'Role must be MPO, MANAGER, or ADMIN',
    });
  }
  if (!isNonEmptyString(empCode) || !rawPassword || !isNonEmptyString(full_name) || !isNonEmptyString(mobile)) {
    return res.status(400).json({
      success: false,
      message: 'sap_employee_code, password, full_name, and mobile are required',
    });
  }

  const parsedTerritoryId = Number(territory_id);
  if (!Number.isInteger(parsedTerritoryId) || parsedTerritoryId <= 0) {
    return res.status(400).json({
      success: false,
      message: 'Valid territory_id is required',
    });
  }

  let conn;
  try {
    conn = await getConnection();
    const passwordHash = await bcrypt.hash(String(rawPassword), 10);
    const parsedManagerId = normalizedRole === 'MPO' && manager_id ? Number(manager_id) : null;

    const insertRes = await conn.execute(
      `INSERT INTO mpo_users (
         sap_employee_code, password_hash, full_name, mobile, email,
         role, must_change_password, is_active, manager_id, territory_id
       ) VALUES (
         :sap_employee_code, :password_hash, :full_name, :mobile, :email,
         :role, 1, 1, :manager_id, :territory_id
       ) RETURNING mpo_id INTO :new_id`,
      {
        sap_employee_code: String(empCode).trim().toUpperCase(),
        password_hash: passwordHash,
        full_name: full_name.trim(),
        mobile: mobile.trim(),
        email: isNonEmptyString(email) ? email.trim() : null,
        role: normalizedRole,
        manager_id: parsedManagerId,
        territory_id: parsedTerritoryId,
        new_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      },
      { autoCommit: false }
    );

    const newUserId = insertRes.outBinds.new_id[0];

    if (normalizedRole === 'MANAGER' && parsedTerritoryId) {
      await conn.execute(
        `UPDATE territories SET manager_id = :managerId WHERE territory_id = :territoryId`,
        { managerId: newUserId, territoryId: parsedTerritoryId },
        { autoCommit: false }
      );
    }

    await logActivity({
      conn,
      actorId: req.user.mpo_id,
      actorRole: req.user.role,
      sourcePlatform: 'WEB',
      actionType: 'USER_CREATED',
      entityType: 'USER',
      entityId: newUserId,
      territoryId: parsedTerritoryId,
      description: `Created ${normalizedRole} user "${full_name.trim()}" (${String(empCode).trim().toUpperCase()})`,
    });

    await conn.commit();
    res.status(201).json({
      success: true,
      message: 'User created successfully',
      mpo_id: newUserId,
    });
  } catch (err) {
    await safeRollback(conn);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// PATCH /api/v1/admin/users/:mpoId
router.patch('/users/:mpoId', async (req, res) => {
  const targetUserId = Number(req.params.mpoId);
  const {
    full_name,
    mobile,
    email,
    role,
    is_active,
    manager_id,
    territory_id,
    new_password,
  } = req.body || {};

  if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
    return res.status(400).json({ success: false, message: 'Invalid mpoId' });
  }

  let conn;
  try {
    conn = await getConnection();
    const sets = [];
    const binds = { targetUserId };
    const changedFields = [];

    if (full_name !== undefined) {
      sets.push('full_name = :full_name');
      binds.full_name = full_name.trim();
      changedFields.push('full_name');
    }
    if (mobile !== undefined) {
      sets.push('mobile = :mobile');
      binds.mobile = mobile;
      changedFields.push('mobile');
    }
    if (email !== undefined) {
      sets.push('email = :email');
      binds.email = email;
      changedFields.push('email');
    }
    if (role !== undefined) {
      const normalizedRole = String(role).toUpperCase();
      if (!['MPO', 'MANAGER', 'ADMIN'].includes(normalizedRole)) {
        return res.status(400).json({ success: false, message: 'Invalid role' });
      }
      sets.push('role = :role');
      binds.role = normalizedRole;
      changedFields.push(`role=${normalizedRole}`);
    }
    if (is_active !== undefined) {
      sets.push('is_active = :is_active');
      binds.is_active = Number(is_active) ? 1 : 0;
      changedFields.push(`is_active=${binds.is_active}`);
    }
    if (manager_id !== undefined) {
      sets.push('manager_id = :manager_id');
      binds.manager_id = manager_id ? Number(manager_id) : null;
      changedFields.push('manager_id');
    }
    if (territory_id !== undefined) {
      sets.push('territory_id = :territory_id');
      binds.territory_id = territory_id ? Number(territory_id) : null;
      changedFields.push('territory_id');
    }
    if (new_password) {
      const passwordHash = await bcrypt.hash(String(new_password), 10);
      sets.push('password_hash = :password_hash, must_change_password = 1');
      binds.password_hash = passwordHash;
      changedFields.push('password_reset');
    }

    if (sets.length === 0) {
      return res.status(400).json({ success: false, message: 'No fields provided to update' });
    }

    const updateRes = await conn.execute(
      `UPDATE mpo_users SET ${sets.join(', ')} WHERE mpo_id = :targetUserId`,
      binds,
      { autoCommit: false }
    );

    if (updateRes.rowsAffected === 0) {
      await safeRollback(conn);
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    if (String(role || '').toUpperCase() === 'MANAGER' && territory_id) {
      await conn.execute(
        `UPDATE territories SET manager_id = :managerId WHERE territory_id = :territoryId`,
        { managerId: targetUserId, territoryId: Number(territory_id) },
        { autoCommit: false }
      );
    }

    await logActivity({
      conn,
      actorId: req.user.mpo_id,
      actorRole: req.user.role,
      sourcePlatform: 'WEB',
      actionType: 'USER_UPDATED',
      entityType: 'USER',
      entityId: targetUserId,
      territoryId: territory_id ? Number(territory_id) : null,
      description: `Updated user #${targetUserId} (${changedFields.join(', ')})`,
    });

    await conn.commit();
    res.json({ success: true, message: 'User updated successfully' });
  } catch (err) {
    await safeRollback(conn);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// ============================================================================
// 3. PRODUCTS & PROMOTIONAL ITEMS (GIFT) MANAGEMENT (GET / POST / PUT)
// ============================================================================

// GET /api/v1/admin/products
router.get('/products', async (req, res) => {
  let conn;
  try {
    conn = await getConnection();
    const result = await conn.execute(
      `SELECT product_id, sap_material_code, brand_name, generic_name,
              strength_dosage, therapeutic_class, is_active
       FROM products
       ORDER BY brand_name`,
      {},
      OUT_OBJ
    );
    res.json({
      success: true,
      products: result.rows.map((p) => ({
        product_id: p.PRODUCT_ID,
        sap_material_code: p.SAP_MATERIAL_CODE,
        brand_name: p.BRAND_NAME,
        generic_name: p.GENERIC_NAME,
        strength_dosage: p.STRENGTH_DOSAGE,
        therapeutic_class: p.THERAPEUTIC_CLASS,
        is_active: Number(p.IS_ACTIVE),
      })),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// POST /api/v1/admin/products
router.post('/products', async (req, res) => {
  const {
    sap_material_code,
    brand_name,
    generic_name,
    strength_dosage,
    therapeutic_class = null,
  } = req.body || {};

  if (!isNonEmptyString(sap_material_code) || !isNonEmptyString(brand_name) || !isNonEmptyString(generic_name)) {
    return res.status(400).json({
      success: false,
      message: 'sap_material_code, brand_name, and generic_name are required',
    });
  }

  let conn;
  try {
    conn = await getConnection();
    const cleanStrength = isNonEmptyString(strength_dosage) ? strength_dosage.trim() : 'N/A';

    const insertRes = await conn.execute(
      `INSERT INTO products (
         sap_material_code, brand_name, generic_name, strength_dosage, therapeutic_class, is_active
       ) VALUES (
         :sap_material_code, :brand_name, :generic_name, :strength_dosage, :therapeutic_class, 1
       ) RETURNING product_id INTO :new_id`,
      {
        sap_material_code: sap_material_code.trim().toUpperCase(),
        brand_name: brand_name.trim(),
        generic_name: generic_name.trim(),
        strength_dosage: cleanStrength,
        therapeutic_class: isNonEmptyString(therapeutic_class) ? therapeutic_class.trim() : null,
        new_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      },
      { autoCommit: false }
    );

    const newProductId = insertRes.outBinds.new_id[0];

    await logActivity({
      conn,
      actorId: req.user.mpo_id,
      actorRole: req.user.role,
      sourcePlatform: 'WEB',
      actionType: 'PRODUCT_ADDED',
      entityType: 'PRODUCT',
      entityId: newProductId,
      description: `Added medicine "${brand_name.trim()}" (${sap_material_code.trim().toUpperCase()})`,
    });

    await conn.commit();
    res.status(201).json({
      success: true,
      message: 'Product added successfully',
      product_id: newProductId,
    });
  } catch (err) {
    await safeRollback(conn);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// PUT /api/v1/admin/products/:productId
router.put('/products/:productId', async (req, res) => {
  const productId = Number(req.params.productId);
  const {
    sap_material_code,
    brand_name,
    generic_name,
    strength_dosage,
    therapeutic_class,
    is_active,
  } = req.body || {};

  if (!Number.isInteger(productId) || productId <= 0) {
    return res.status(400).json({ success: false, message: 'Invalid productId' });
  }

  let conn;
  try {
    conn = await getConnection();
    const updateRes = await conn.execute(
      `UPDATE products
       SET sap_material_code = NVL(:sap_material_code, sap_material_code),
           brand_name = NVL(:brand_name, brand_name),
           generic_name = NVL(:generic_name, generic_name),
           strength_dosage = NVL(:strength_dosage, strength_dosage),
           therapeutic_class = NVL(:therapeutic_class, therapeutic_class),
           is_active = NVL(:is_active, is_active)
       WHERE product_id = :productId`,
      {
        sap_material_code: sap_material_code ? sap_material_code.trim().toUpperCase() : null,
        brand_name: brand_name ? brand_name.trim() : null,
        generic_name: generic_name ? generic_name.trim() : null,
        strength_dosage: isNonEmptyString(strength_dosage) ? strength_dosage.trim() : null,
        therapeutic_class: therapeutic_class !== undefined ? therapeutic_class : null,
        is_active: is_active !== undefined ? (Number(is_active) ? 1 : 0) : null,
        productId,
      },
      { autoCommit: false }
    );

    if (updateRes.rowsAffected === 0) {
      await safeRollback(conn);
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    await logActivity({
      conn,
      actorId: req.user.mpo_id,
      actorRole: req.user.role,
      sourcePlatform: 'WEB',
      actionType: 'PRODUCT_UPDATED',
      entityType: 'PRODUCT',
      entityId: productId,
      description: `Updated medicine #${productId}${brand_name ? ` ("${brand_name}")` : ''}`,
    });

    await conn.commit();
    res.json({ success: true, message: 'Product updated successfully' });
  } catch (err) {
    await safeRollback(conn);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// GET /api/v1/admin/gifts
router.get('/gifts', async (req, res) => {
  let conn;
  try {
    conn = await getConnection();
    const result = await conn.execute(
      `SELECT gift_id, gift_code, gift_name, category, unit, is_active
       FROM promotional_items
       ORDER BY gift_name`,
      {},
      OUT_OBJ
    );
    res.json({
      success: true,
      gifts: result.rows.map((g) => ({
        gift_id: g.GIFT_ID,
        gift_code: g.GIFT_CODE,
        gift_name: g.GIFT_NAME,
        category: g.CATEGORY,
        unit: g.UNIT,
        is_active: Number(g.IS_ACTIVE),
      })),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// POST /api/v1/admin/gifts
router.post('/gifts', async (req, res) => {
  const { gift_code, gift_name, category = 'General', unit = 'PCS' } = req.body || {};
  if (!isNonEmptyString(gift_code) || !isNonEmptyString(gift_name)) {
    return res.status(400).json({
      success: false,
      message: 'gift_code and gift_name are required',
    });
  }

  let conn;
  try {
    conn = await getConnection();
    const insertRes = await conn.execute(
      `INSERT INTO promotional_items (gift_code, gift_name, category, unit, is_active)
       VALUES (:gift_code, :gift_name, :category, :unit, 1)
       RETURNING gift_id INTO :new_id`,
      {
        gift_code: gift_code.trim().toUpperCase(),
        gift_name: gift_name.trim(),
        category: category.trim(),
        unit: unit.trim().toUpperCase(),
        new_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      },
      { autoCommit: false }
    );

    const newGiftId = insertRes.outBinds.new_id[0];

    await logActivity({
      conn,
      actorId: req.user.mpo_id,
      actorRole: req.user.role,
      sourcePlatform: 'WEB',
      actionType: 'PROMOTIONAL_ITEM_ADDED',
      entityType: 'GIFT',
      entityId: newGiftId,
      description: `Added promotional item "${gift_name.trim()}" (${gift_code.trim().toUpperCase()})`,
    });

    await conn.commit();
    res.status(201).json({
      success: true,
      message: 'Promotional item added successfully',
      gift_id: newGiftId,
    });
  } catch (err) {
    await safeRollback(conn);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// PUT /api/v1/admin/gifts/:giftId
router.put('/gifts/:giftId', async (req, res) => {
  const giftId = Number(req.params.giftId);
  const { gift_code, gift_name, category, unit, is_active } = req.body || {};

  if (!Number.isInteger(giftId) || giftId <= 0) {
    return res.status(400).json({ success: false, message: 'Invalid giftId' });
  }

  let conn;
  try {
    conn = await getConnection();
    const updateRes = await conn.execute(
      `UPDATE promotional_items
       SET gift_code = NVL(:gift_code, gift_code),
           gift_name = NVL(:gift_name, gift_name),
           category = NVL(:category, category),
           unit = NVL(:unit, unit),
           is_active = NVL(:is_active, is_active)
       WHERE gift_id = :giftId`,
      {
        gift_code: gift_code ? gift_code.trim().toUpperCase() : null,
        gift_name: gift_name ? gift_name.trim() : null,
        category: category ? category.trim() : null,
        unit: unit ? unit.trim().toUpperCase() : null,
        is_active: is_active !== undefined ? (Number(is_active) ? 1 : 0) : null,
        giftId,
      },
      { autoCommit: false }
    );

    if (updateRes.rowsAffected === 0) {
      await safeRollback(conn);
      return res.status(404).json({ success: false, message: 'Promotional item not found' });
    }

    await logActivity({
      conn,
      actorId: req.user.mpo_id,
      actorRole: req.user.role,
      sourcePlatform: 'WEB',
      actionType: 'PROMOTIONAL_ITEM_UPDATED',
      entityType: 'GIFT',
      entityId: giftId,
      description: `Updated promotional item #${giftId}${gift_name ? ` ("${gift_name}")` : ''}`,
    });

    await conn.commit();
    res.json({ success: true, message: 'Promotional item updated successfully' });
  } catch (err) {
    await safeRollback(conn);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// ============================================================================
// 4. SAMPLE & GIFT STOCK ALLOCATION TO MPO
// ============================================================================

// GET /api/v1/admin/stocks/:mpoId
router.get('/stocks/:mpoId', async (req, res) => {
  const mpoId = Number(req.params.mpoId);
  let conn;
  try {
    conn = await getConnection();
    const [samplesRes, giftsRes] = await Promise.all([
      conn.execute(
        `SELECT s.product_id, p.brand_name, p.strength_dosage, s.allocated_qty, s.available_qty
         FROM mpo_sample_stocks s
         JOIN products p ON s.product_id = p.product_id
         WHERE s.mpo_id = :mpoId
         ORDER BY p.brand_name`,
        { mpoId },
        OUT_OBJ
      ),
      conn.execute(
        `SELECT g.gift_id, i.gift_name, i.unit, g.available_qty, g.updated_at
         FROM mpo_gift_stocks g
         JOIN promotional_items i ON g.gift_id = i.gift_id
         WHERE g.mpo_id = :mpoId
         ORDER BY i.gift_name`,
        { mpoId },
        OUT_OBJ
      ),
    ]);

    res.json({
      success: true,
      sample_stocks: samplesRes.rows.map((r) => ({
        product_id: r.PRODUCT_ID,
        brand_name: r.BRAND_NAME,
        strength_dosage: r.STRENGTH_DOSAGE,
        allocated_qty: Number(r.ALLOCATED_QTY || 0),
        available_qty: Number(r.AVAILABLE_QTY || 0),
      })),
      gift_stocks: giftsRes.rows.map((r) => ({
        gift_id: r.GIFT_ID,
        gift_name: r.GIFT_NAME,
        unit: r.UNIT,
        available_qty: Number(r.AVAILABLE_QTY || 0),
        updated_at: r.UPDATED_AT,
      })),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

// POST /api/v1/admin/allocate-stock
router.post('/allocate-stock', async (req, res) => {
  const { mpo_id, item_type, item_id, quantity } = req.body || {};
  const qty = Number(quantity);
  const type = String(item_type || '').toUpperCase();

  if (!mpo_id || !item_id || !['SAMPLE', 'GIFT'].includes(type) || !Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({
      success: false,
      message: 'Valid mpo_id, item_type (SAMPLE or GIFT), item_id, and positive quantity are required',
    });
  }

  let conn;
  try {
    conn = await getConnection();

    // Fetch MPO territory_id for accurate audit log filtering
    const mpoRes = await conn.execute(
      `SELECT full_name, territory_id FROM mpo_users WHERE mpo_id = :mpoId`,
      { mpoId: Number(mpo_id) },
      OUT_OBJ
    );
    const mpoTerritoryId = mpoRes.rows[0]?.TERRITORY_ID || null;
    const mpoName = mpoRes.rows[0]?.FULL_NAME || `MPO #${mpo_id}`;

    if (type === 'SAMPLE') {
      await conn.execute(
        `MERGE INTO mpo_sample_stocks target
         USING (SELECT :mpoId AS mpo_id, :itemId AS product_id FROM dual) src
         ON (target.mpo_id = src.mpo_id AND target.product_id = src.product_id)
         WHEN MATCHED THEN
           UPDATE SET target.allocated_qty = NVL(target.allocated_qty, 0) + :qty,
                      target.available_qty = NVL(target.available_qty, 0) + :qty
         WHEN NOT MATCHED THEN
           INSERT (mpo_id, product_id, allocated_qty, available_qty)
           VALUES (:mpoId, :itemId, :qty, :qty)`,
        { mpoId: Number(mpo_id), itemId: Number(item_id), qty },
        { autoCommit: false }
      );
    } else {
      await conn.execute(
        `MERGE INTO mpo_gift_stocks target
         USING (SELECT :mpoId AS mpo_id, :itemId AS gift_id FROM dual) src
         ON (target.mpo_id = src.mpo_id AND target.gift_id = src.gift_id)
         WHEN MATCHED THEN
           UPDATE SET target.available_qty = NVL(target.available_qty, 0) + :qty,
                      target.updated_at = CURRENT_TIMESTAMP
         WHEN NOT MATCHED THEN
           INSERT (mpo_id, gift_id, available_qty, updated_at)
           VALUES (:mpoId, :itemId, :qty, CURRENT_TIMESTAMP)`,
        { mpoId: Number(mpo_id), itemId: Number(item_id), qty },
        { autoCommit: false }
      );
    }

    const targetMpoId = Number(mpo_id);

    await logActivity({
      conn,
      actorId: req.user.mpo_id,
      actorRole: req.user.role,
      sourcePlatform: 'WEB',
      actionType: 'STOCK_ALLOCATED',
      entityType: type,
      entityId: Number(item_id),
      territoryId: mpoTerritoryId,
      description: `Allocated ${qty} ${type} unit(s) to MPO #${targetMpoId}`,
    });

    await conn.commit();
    res.json({ success: true, message: 'Stock allocated successfully' });
  } catch (err) {
    await safeRollback(conn);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    await closeConnection(conn);
  }
});

export default router;
