import express from 'express';
import oracledb from 'oracledb';
import { getConnection, closeConnection } from '../config/db.js';
import { authenticateToken, authorizeRoles } from '../middleware/authMiddleware.js';
import { isNonEmptyString, normalizeTargetBrands, toNullableNumber } from '../utils/doctorHelpers.js';
import { parseWorkWithList } from '../utils/visitHelpers.js';

const router = express.Router();
const OUT_OBJ = { outFormat: oracledb.OUT_FORMAT_OBJECT };

// Restrict all reporting endpoints to Manager (team/territory scoped) and Admin (global)
router.use(authenticateToken, authorizeRoles('MANAGER', 'ADMIN'));

const VALID_QUALIFIED_FILTERS = ['ALL', 'QUALIFIED', 'NON_QUALIFIED'];

// ============================================================================
// Shared Validation & Normalization Helpers
// ============================================================================

function parseYmdParam(raw, fieldName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  const str = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    throw new Error(`Invalid ${fieldName}. Expected YYYY-MM-DD`);
  }
  const parsed = new Date(`${str}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ${fieldName}. Expected YYYY-MM-DD`);
  }
  return str;
}

function parseOptionalPositiveInt(raw, fieldName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${fieldName}`);
  }
  return parsed;
}

function parseQualifiedFilter(raw) {
  if (!isNonEmptyString(raw)) return 'ALL';
  const normalized = raw.trim().toUpperCase();
  if (!VALID_QUALIFIED_FILTERS.includes(normalized)) {
    throw new Error(`Invalid qualified filter. Allowed: ${VALID_QUALIFIED_FILTERS.join(', ')}`);
  }
  return normalized;
}

function isDoctorQualified(isQualifiedRaw, degree) {
  if (isQualifiedRaw === 1 || isQualifiedRaw === true) return true;
  if (isQualifiedRaw === 0 || isQualifiedRaw === false) return false;
  if (typeof isQualifiedRaw === 'string') {
    const upper = isQualifiedRaw.trim().toUpperCase();
    if (upper === '1' || upper === 'Y' || upper === 'TRUE') return true;
    if (upper === '0' || upper === 'N' || upper === 'FALSE') return false;
  }
  return /\b(MBBS|BDS)\b/i.test(String(degree || ''));
}

function formatDoctorDisplayName(title, fullName) {
  const rawName = String(fullName || '').trim();
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) return rawName;
  return rawName.toLowerCase().startsWith(cleanTitle.toLowerCase())
    ? rawName
    : `${cleanTitle} ${rawName}`.trim();
}

function buildTeamScopeClause(reqUser, mpoAlias = 'u', terrAlias = 't', binds = {}) {
  if (reqUser.role === 'ADMIN') return '';
  binds.requester_mpo_id = reqUser.mpo_id;
  binds.requester_territory_id = reqUser.territory_id ?? null;
  return `AND (${mpoAlias}.manager_id = :requester_mpo_id OR ${mpoAlias}.mpo_id = :requester_mpo_id OR (UPPER(${mpoAlias}.role) = 'MPO' AND (${terrAlias}.manager_id = :requester_mpo_id OR ${mpoAlias}.territory_id = :requester_territory_id)))`;
}

function buildInClause(values, prefix, bindsObj) {
  return values.map((val, idx) => {
    const key = `${prefix}${idx}`;
    bindsObj[key] = val;
    return `:${key}`;
  });
}

function matchesSearchText(fields, searchTerm) {
  if (!searchTerm) return true;
  const q = searchTerm.toLowerCase();
  return fields
    .filter((f) => f !== undefined && f !== null && String(f).trim() !== '')
    .some((f) => String(f).toLowerCase().includes(q));
}

// Load active products and lookup maps by product_id and normalized brand_name
async function loadProductCatalog(connection) {
  const res = await connection.execute(
    `SELECT product_id, sap_material_code, brand_name, generic_name, strength_dosage
     FROM products
     WHERE is_active = 1
     ORDER BY brand_name ASC`,
    {},
    OUT_OBJ
  );

  const byId = new Map();
  const byNormalizedBrand = new Map();
  const catalog = res.rows.map((r) => {
    const prod = {
      product_id: r.PRODUCT_ID,
      sap_material_code: r.SAP_MATERIAL_CODE,
      brand_name: r.BRAND_NAME,
      generic_name: r.GENERIC_NAME,
      strength_dosage: r.STRENGTH_DOSAGE,
    };
    byId.set(prod.product_id, prod);
    if (isNonEmptyString(prod.brand_name)) {
      byNormalizedBrand.set(prod.brand_name.trim().toLowerCase(), prod);
    }
    return prod;
  });

  return { catalog, byId, byNormalizedBrand };
}

function resolveProductFromRef(productIdRaw, brandNameRaw, productCatalog) {
  const pid = toNullableNumber(productIdRaw);
  if (Number.isInteger(pid) && productCatalog.byId.has(pid)) {
    return productCatalog.byId.get(pid);
  }
  if (isNonEmptyString(brandNameRaw)) {
    const normalized = brandNameRaw.trim().toLowerCase();
    if (productCatalog.byNormalizedBrand.has(normalized)) {
      return productCatalog.byNormalizedBrand.get(normalized);
    }
  }
  return null;
}

// Fetch scoped visits enriched with unified call-time + post-call prescriptions & visit_items
async function fetchScopedVisitsReportData(
  connection,
  reqUser,
  { fromDate = null, toDate = null, mpoId = null, doctorId = null, orderDir = 'DESC' } = {}
) {
  const conditions = ['1 = 1'];
  const binds = {};

  const scopeClause = buildTeamScopeClause(reqUser, 'u', 't', binds);
  if (scopeClause) {
    conditions.push(scopeClause.replace(/^AND\s+/, ''));
  }

  if (fromDate) {
    binds.from_date = fromDate;
    conditions.push(`TRUNC(vl.visit_date) >= TO_DATE(:from_date, 'YYYY-MM-DD')`);
  }
  if (toDate) {
    binds.to_date = toDate;
    conditions.push(`TRUNC(vl.visit_date) <= TO_DATE(:to_date, 'YYYY-MM-DD')`);
  }
  if (mpoId) {
    binds.filter_mpo_id = mpoId;
    conditions.push('vl.mpo_id = :filter_mpo_id');
  }
  if (doctorId) {
    binds.filter_doctor_id = doctorId;
    conditions.push('vl.doctor_id = :filter_doctor_id');
  }

  const orderSql =
    orderDir === 'ASC'
      ? 'TRUNC(vl.visit_date) ASC, vl.check_in_time ASC, vl.created_at ASC'
      : 'TRUNC(vl.visit_date) DESC, vl.check_in_time DESC, vl.created_at DESC';

  const visitsRes = await connection.execute(
    `SELECT vl.visit_id,
            vl.mpo_id,
            u.sap_employee_code AS employee_code,
            u.full_name AS mpo_name,
            vl.doctor_id,
            d.title AS doctor_title,
            d.full_name AS doctor_full_name,
            d.degree,
            d.specialty,
            d.designation,
            d.is_qualified,
            vl.chamber_id,
            COALESCE(dc.chamber_name, d.hospital_name) AS chamber_name,
            COALESCE(dc.chamber_address, d.chamber_address) AS chamber_address,
            COALESCE(t.sap_territory_code, TO_CHAR(t.territory_id), '') AS territory_code,
            t.territory_name,
            TO_CHAR(vl.visit_date, 'YYYY-MM-DD') AS visit_date,
            TO_CHAR(vl.check_in_time, 'YYYY-MM-DD"T"HH24:MI:SS') AS check_in_time,
            vl.visit_shift,
            vl.check_in_lat,
            vl.check_in_lng,
            vl.gps_location_name,
            vl.distance_meters,
            vl.prescription_photo_url,
            vl.target_brands_json,
            vl.work_with_json
     FROM visit_logs vl
     JOIN mpo_users u ON vl.mpo_id = u.mpo_id
     JOIN doctors d ON vl.doctor_id = d.doctor_id
     LEFT JOIN doctor_chambers dc ON vl.chamber_id = dc.chamber_id
     LEFT JOIN territories t ON COALESCE(dc.territory_id, d.territory_id, u.territory_id) = t.territory_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY ${orderSql}`,
    binds,
    OUT_OBJ
  );

  if (visitsRes.rows.length === 0) {
    return [];
  }

  const visitIds = [...new Set(visitsRes.rows.map((r) => r.VISIT_ID))];
  const mpoIds = [...new Set(visitsRes.rows.map((r) => r.MPO_ID))];
  const doctorIds = [...new Set(visitsRes.rows.map((r) => r.DOCTOR_ID))];

  // Batch-load VISIT_ITEMS (legacy/explicit detailing items)
  const visitItemsByVisitId = new Map();
  const viBinds = {};
  const viPlaceholders = buildInClause(visitIds, 'viid', viBinds);
  const viRes = await connection.execute(
    `SELECT vi.visit_id, vi.product_id, vi.is_detailed, p.brand_name
     FROM visit_items vi
     LEFT JOIN products p ON vi.product_id = p.product_id
     WHERE vi.visit_id IN (${viPlaceholders.join(', ')})`,
    viBinds,
    OUT_OBJ
  );
  for (const row of viRes.rows) {
    const list = visitItemsByVisitId.get(row.VISIT_ID) || [];
    list.push({
      product_id: row.PRODUCT_ID,
      brand_name: row.BRAND_NAME || null,
      is_detailed: Number(row.IS_DETAILED ?? 1),
    });
    visitItemsByVisitId.set(row.VISIT_ID, list);
  }

  // Batch-load attached PRESCRIPTION_CAPTURES (visit_id OR same-day NULL fallback)
  const rxBinds = {};
  const vPh = buildInClause(visitIds, 'rxv', rxBinds);
  const mPh = buildInClause(mpoIds, 'rxm', rxBinds);
  const dPh = buildInClause(doctorIds, 'rxd', rxBinds);

  const rxRes = await connection.execute(
    `SELECT pc.prescription_id,
            pc.mpo_id,
            pc.doctor_id,
            pc.visit_id,
            pc.image_url,
            TO_CHAR(pc.capture_time, 'YYYY-MM-DD') AS capture_date,
            TO_CHAR(pc.capture_time, 'YYYY-MM-DD"T"HH24:MI:SS') AS capture_time
     FROM prescription_captures pc
     WHERE pc.visit_id IN (${vPh.join(', ')})
        OR (
          pc.visit_id IS NULL
          AND pc.mpo_id IN (${mPh.join(', ')})
          AND pc.doctor_id IN (${dPh.join(', ')})
        )
     ORDER BY pc.capture_time DESC`,
    rxBinds,
    OUT_OBJ
  );

  // Map latest visit per (mpo_id, doctor_id, visit_date) for NULL visit_id fallback
  const latestVisitByTuple = new Map();
  for (const vRow of visitsRes.rows) {
    const key = `${vRow.MPO_ID}|${vRow.DOCTOR_ID}|${vRow.VISIT_DATE}`;
    if (!latestVisitByTuple.has(key)) {
      latestVisitByTuple.set(key, vRow.VISIT_ID);
    }
  }

  const rxRowsByVisitId = new Map();
  const allPrescriptionIds = new Set();
  for (const rxRow of rxRes.rows) {
    const targetVisitId =
      rxRow.VISIT_ID ||
      latestVisitByTuple.get(`${rxRow.MPO_ID}|${rxRow.DOCTOR_ID}|${rxRow.CAPTURE_DATE}`) ||
      null;
    if (!targetVisitId) continue;

    const list = rxRowsByVisitId.get(targetVisitId) || [];
    list.push(rxRow);
    rxRowsByVisitId.set(targetVisitId, list);
    if (rxRow.PRESCRIPTION_ID) {
      allPrescriptionIds.add(rxRow.PRESCRIPTION_ID);
    }
  }

  // Batch-load PRESCRIPTION_ITEMS with PRODUCTS join for brand resolution
  const itemsByPrescriptionId = new Map();
  if (allPrescriptionIds.size > 0) {
    const rxIds = Array.from(allPrescriptionIds);
    const piBinds = {};
    const piPh = buildInClause(rxIds, 'piid', piBinds);

    const piRes = await connection.execute(
      `SELECT pi.prescription_id,
              pi.product_id,
              COALESCE(pi.medicine_name, TRIM(p.brand_name || ' ' || NVL(p.strength_dosage, ''))) AS medicine_name,
              p.brand_name,
              pi.quantity
       FROM prescription_items pi
       LEFT JOIN products p ON pi.product_id = p.product_id
       WHERE pi.prescription_id IN (${piPh.join(', ')})
       ORDER BY pi.rx_item_id ASC`,
      piBinds,
      OUT_OBJ
    );

    for (const item of piRes.rows) {
      const list = itemsByPrescriptionId.get(item.PRESCRIPTION_ID) || [];
      list.push({
        product_id: item.PRODUCT_ID ?? null,
        medicine_name: item.MEDICINE_NAME || null,
        brand_name: item.BRAND_NAME || null,
        quantity: Number(item.QUANTITY || 1),
      });
      itemsByPrescriptionId.set(item.PRESCRIPTION_ID, list);
    }
  }

  // Assemble unified visit objects
  return visitsRes.rows.map((row) => {
    const seenRxIds = new Set();
    const seenUrls = new Set();
    const prescriptions = [];

    for (const rx of rxRowsByVisitId.get(row.VISIT_ID) || []) {
      if (rx.PRESCRIPTION_ID && seenRxIds.has(rx.PRESCRIPTION_ID)) continue;
      if (rx.PRESCRIPTION_ID) seenRxIds.add(rx.PRESCRIPTION_ID);

      const imgUrl = isNonEmptyString(rx.IMAGE_URL) ? rx.IMAGE_URL.trim() : null;
      if (imgUrl) seenUrls.add(imgUrl);

      const rawItems = itemsByPrescriptionId.get(rx.PRESCRIPTION_ID) || [];
      prescriptions.push({
        prescription_id: rx.PRESCRIPTION_ID,
        image_url: imgUrl,
        capture_time: rx.CAPTURE_TIME || null,
        items: rawItems.map(({ product_id, medicine_name, quantity }) => ({
          product_id,
          medicine_name,
          quantity,
        })),
        _rawItems: rawItems,
      });
    }

    const callTimePhotoUrl = isNonEmptyString(row.PRESCRIPTION_PHOTO_URL)
      ? row.PRESCRIPTION_PHOTO_URL.trim()
      : null;

    if (callTimePhotoUrl && !seenUrls.has(callTimePhotoUrl)) {
      prescriptions.unshift({
        prescription_id: `call-${row.VISIT_ID}`,
        image_url: callTimePhotoUrl,
        capture_time: row.CHECK_IN_TIME || row.VISIT_DATE || null,
        items: [],
        _rawItems: [],
      });
    }

    return {
      visit_id: row.VISIT_ID,
      visit_date: row.VISIT_DATE,
      check_in_time: row.CHECK_IN_TIME,
      visit_shift: row.VISIT_SHIFT || null,
      mpo_id: row.MPO_ID,
      mpo_name: row.MPO_NAME,
      employee_code: row.EMPLOYEE_CODE || '',
      territory_code: row.TERRITORY_CODE || '',
      territory_name: row.TERRITORY_NAME || null,
      doctor_id: row.DOCTOR_ID,
      doctor_name: formatDoctorDisplayName(row.DOCTOR_TITLE, row.DOCTOR_FULL_NAME),
      degree: row.DEGREE || null,
      specialty: row.SPECIALTY || null,
      designation: row.DESIGNATION || null,
      is_qualified: isDoctorQualified(row.IS_QUALIFIED, row.DEGREE),
      chamber_name: row.CHAMBER_NAME || null,
      chamber_address: row.CHAMBER_ADDRESS || null,
      location_text: row.GPS_LOCATION_NAME || row.CHAMBER_ADDRESS || null,
      check_in_lat: row.CHECK_IN_LAT ?? null,
      check_in_lng: row.CHECK_IN_LNG ?? null,
      distance_meters: row.DISTANCE_METERS ?? null,
      work_with: parseWorkWithList(row.WORK_WITH_JSON),
      target_brands: normalizeTargetBrands(row.TARGET_BRANDS_JSON),
      visit_items: visitItemsByVisitId.get(row.VISIT_ID) || [],
      rx_count: prescriptions.length,
      prescriptions,
    };
  });
}

function stripInternalPrescriptionFields(prescriptions) {
  return prescriptions.map(({ prescription_id, image_url, capture_time, items }) => ({
    prescription_id,
    image_url,
    capture_time,
    items,
  }));
}

// ============================================================================
// 1. GET /api/v1/reports/rx-calls
// ============================================================================
router.get('/rx-calls', async (req, res) => {
  let fromDate = null;
  let toDate = null;
  let mpoId = null;
  let doctorId = null;
  try {
    fromDate = parseYmdParam(req.query?.from_date, 'from_date');
    toDate = parseYmdParam(req.query?.to_date, 'to_date');
    mpoId = parseOptionalPositiveInt(req.query?.mpo_id, 'mpo_id');
    doctorId = parseOptionalPositiveInt(req.query?.doctor_id, 'doctor_id');
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const searchTerm = isNonEmptyString(req.query?.search) ? req.query.search.trim() : '';

  let connection;
  try {
    connection = await getConnection();
    const [visits, productCatalog] = await Promise.all([
      fetchScopedVisitsReportData(connection, req.user, {
        fromDate,
        toDate,
        mpoId,
        doctorId,
        orderDir: 'DESC',
      }),
      loadProductCatalog(connection),
    ]);

    const rxCalls = visits
      .filter((v) => v.rx_count > 0)
      .map((v) => {
        const brandCounts = new Map();

        for (const rx of v.prescriptions) {
          for (const item of rx._rawItems || []) {
            const matched = resolveProductFromRef(
              item.product_id,
              item.brand_name || item.medicine_name,
              productCatalog
            );
            const pid = matched?.product_id ?? item.product_id ?? null;
            const bName = matched?.brand_name || item.brand_name || item.medicine_name || 'Unknown Brand';
            const key = pid !== null ? `id:${pid}` : `name:${bName.toLowerCase()}`;
            const current = brandCounts.get(key) || {
              product_id: pid,
              brand_name: bName,
              count: 0,
            };
            current.count += 1;
            brandCounts.set(key, current);
          }
        }

        return {
          visit_id: v.visit_id,
          visit_date: v.visit_date,
          mpo_id: v.mpo_id,
          mpo_name: v.mpo_name,
          employee_code: v.employee_code,
          territory_name: v.territory_name,
          doctor_id: v.doctor_id,
          doctor_name: v.doctor_name,
          degree: v.degree,
          specialty: v.specialty,
          is_qualified: v.is_qualified,
          chamber_name: v.chamber_name,
          rx_count: v.rx_count,
          brands_tagged: Array.from(brandCounts.values()),
          prescriptions: stripInternalPrescriptionFields(v.prescriptions),
        };
      })
      .filter((row) =>
        matchesSearchText(
          [
            row.doctor_name,
            row.mpo_name,
            row.employee_code,
            row.chamber_name,
            ...row.brands_tagged.map((b) => b.brand_name),
            ...row.prescriptions.flatMap((p) => p.items.map((i) => i.medicine_name)),
          ],
          searchTerm
        )
      );

    const uniqueDoctors = new Set(rxCalls.map((r) => r.doctor_id));
    const uniqueBrands = new Set();
    let totalRxPhotos = 0;

    for (const r of rxCalls) {
      totalRxPhotos += r.rx_count;
      for (const b of r.brands_tagged) {
        uniqueBrands.add(b.product_id !== null ? `id:${b.product_id}` : `name:${b.brand_name.toLowerCase()}`);
      }
    }

    res.json({
      success: true,
      summary: {
        total_rx_calls: rxCalls.length,
        total_rx_photos: totalRxPhotos,
        unique_doctors: uniqueDoctors.size,
        unique_brands: uniqueBrands.size,
      },
      items: rxCalls,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to load Rx calls report',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// ============================================================================
// 2. GET /api/v1/reports/mpo-call-summary
// ============================================================================
router.get('/mpo-call-summary', async (req, res) => {
  let fromDate = null;
  let toDate = null;
  try {
    fromDate = parseYmdParam(req.query?.from_date, 'from_date');
    toDate = parseYmdParam(req.query?.to_date, 'to_date');
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const searchTerm = isNonEmptyString(req.query?.search) ? req.query.search.trim() : '';

  let connection;
  try {
    connection = await getConnection();

    const mpoBinds = {};
    const mpoScope = buildTeamScopeClause(req.user, 'u', 't', mpoBinds);

    const [mposRes, visits] = await Promise.all([
      connection.execute(
        `SELECT u.mpo_id,
                u.sap_employee_code AS employee_code,
                u.full_name AS mpo_name,
                COALESCE(t.sap_territory_code, TO_CHAR(t.territory_id), '') AS territory_code,
                t.territory_name
         FROM mpo_users u
         LEFT JOIN territories t ON u.territory_id = t.territory_id
         WHERE u.role = 'MPO'
           AND u.is_active = 1
           ${mpoScope}
         ORDER BY u.full_name ASC`,
        mpoBinds,
        OUT_OBJ
      ),
      fetchScopedVisitsReportData(connection, req.user, {
        fromDate,
        toDate,
        orderDir: 'DESC',
      }),
    ]);

    const summaryByMpo = new Map();

    for (const m of mposRes.rows) {
      summaryByMpo.set(m.MPO_ID, {
        mpo_id: m.MPO_ID,
        employee_code: m.EMPLOYEE_CODE || '',
        mpo_name: m.MPO_NAME,
        territory_code: m.TERRITORY_CODE || '',
        territory_name: m.TERRITORY_NAME || null,
        total_calls: 0,
        total_rx: 0,
        qualified_calls: 0,
        non_qualified_calls: 0,
        qualified_rx: 0,
        non_qualified_rx: 0,
      });
    }

    for (const v of visits) {
      if (!summaryByMpo.has(v.mpo_id)) {
        summaryByMpo.set(v.mpo_id, {
          mpo_id: v.mpo_id,
          employee_code: v.employee_code || '',
          mpo_name: v.mpo_name,
          territory_code: v.territory_code || '',
          territory_name: v.territory_name || null,
          total_calls: 0,
          total_rx: 0,
          qualified_calls: 0,
          non_qualified_calls: 0,
          qualified_rx: 0,
          non_qualified_rx: 0,
        });
      }

      const agg = summaryByMpo.get(v.mpo_id);
      agg.total_calls += 1;
      agg.total_rx += v.rx_count;
      if (v.is_qualified) {
        agg.qualified_calls += 1;
        agg.qualified_rx += v.rx_count;
      } else {
        agg.non_qualified_calls += 1;
        agg.non_qualified_rx += v.rx_count;
      }
    }

    const items = Array.from(summaryByMpo.values())
      .filter((row) =>
        matchesSearchText(
          [row.mpo_name, row.employee_code, row.territory_code, row.territory_name],
          searchTerm
        )
      )
      .sort((a, b) => {
        if (b.total_calls !== a.total_calls) return b.total_calls - a.total_calls;
        return a.mpo_name.localeCompare(b.mpo_name);
      });

    const totals = items.reduce(
      (acc, row) => {
        acc.total_mpos += 1;
        acc.total_calls += row.total_calls;
        acc.total_rx += row.total_rx;
        acc.qualified_calls += row.qualified_calls;
        acc.non_qualified_calls += row.non_qualified_calls;
        acc.qualified_rx += row.qualified_rx;
        acc.non_qualified_rx += row.non_qualified_rx;
        return acc;
      },
      {
        total_mpos: 0,
        total_calls: 0,
        total_rx: 0,
        qualified_calls: 0,
        non_qualified_calls: 0,
        qualified_rx: 0,
        non_qualified_rx: 0,
      }
    );

    res.json({
      success: true,
      totals,
      items,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to load MPO call summary',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// ============================================================================
// 3. GET /api/v1/reports/mpo-call-details
// ============================================================================
router.get('/mpo-call-details', async (req, res) => {
  let fromDate = null;
  let toDate = null;
  let mpoId = null;
  let qualifiedFilter = 'ALL';
  try {
    fromDate = parseYmdParam(req.query?.from_date, 'from_date');
    toDate = parseYmdParam(req.query?.to_date, 'to_date');
    mpoId = parseOptionalPositiveInt(req.query?.mpo_id, 'mpo_id');
    qualifiedFilter = parseQualifiedFilter(req.query?.qualified);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const searchTerm = isNonEmptyString(req.query?.search) ? req.query.search.trim() : '';

  let connection;
  try {
    connection = await getConnection();
    const visits = await fetchScopedVisitsReportData(connection, req.user, {
      fromDate,
      toDate,
      mpoId,
      orderDir: 'ASC',
    });

    const filtered = visits
      .filter((v) => {
        if (qualifiedFilter === 'QUALIFIED' && !v.is_qualified) return false;
        if (qualifiedFilter === 'NON_QUALIFIED' && v.is_qualified) return false;
        return matchesSearchText(
          [v.doctor_name, v.chamber_name, v.chamber_address, v.degree, v.mpo_name],
          searchTerm
        );
      })
      .map((v) => ({
        visit_id: v.visit_id,
        visit_date: v.visit_date,
        check_in_time: v.check_in_time,
        visit_shift: v.visit_shift,
        mpo_id: v.mpo_id,
        mpo_name: v.mpo_name,
        employee_code: v.employee_code,
        territory_code: v.territory_code,
        territory_name: v.territory_name,
        doctor_id: v.doctor_id,
        doctor_name: v.doctor_name,
        degree: v.degree,
        specialty: v.specialty,
        designation: v.designation,
        is_qualified: v.is_qualified,
        chamber_name: v.chamber_name,
        chamber_address: v.chamber_address,
        location_text: v.location_text,
        check_in_lat: v.check_in_lat,
        check_in_lng: v.check_in_lng,
        distance_meters: v.distance_meters,
        work_with: v.work_with,
        rx_count: v.rx_count,
        prescriptions: stripInternalPrescriptionFields(v.prescriptions),
      }));

    const uniqueDoctors = new Set(filtered.map((v) => v.doctor_id));
    const summary = filtered.reduce(
      (acc, v) => {
        acc.total_calls += 1;
        acc.total_rx += v.rx_count;
        if (v.is_qualified) {
          acc.qualified_calls += 1;
          acc.qualified_rx += v.rx_count;
        } else {
          acc.non_qualified_calls += 1;
          acc.non_qualified_rx += v.rx_count;
        }
        return acc;
      },
      {
        total_calls: 0,
        total_rx: 0,
        unique_doctors: uniqueDoctors.size,
        qualified_calls: 0,
        non_qualified_calls: 0,
        qualified_rx: 0,
        non_qualified_rx: 0,
      }
    );

    res.json({
      success: true,
      summary,
      items: filtered,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to load MPO call details',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// Helper: Extract distinct detailed products for a single visit from VISIT_ITEMS + TARGET_BRANDS_JSON
function extractDetailedProductsForVisit(visit, productCatalog) {
  const matchedProducts = new Map();

  for (const vi of visit.visit_items) {
    if (vi.is_detailed === 0) continue;
    const prod = resolveProductFromRef(vi.product_id, vi.brand_name, productCatalog);
    if (prod) matchedProducts.set(prod.product_id, prod);
  }

  for (const tb of visit.target_brands) {
    const prod = resolveProductFromRef(tb.product_id, tb.brand_name, productCatalog);
    if (prod) matchedProducts.set(prod.product_id, prod);
  }

  return Array.from(matchedProducts.values());
}

// Fetch standalone Rx rows (in range) that did not attach to any visit in fetchScopedVisitsReportData
async function fetchScopedStandaloneRx(
  connection,
  reqUser,
  { fromDate = null, toDate = null, mpoId = null } = {}
) {
  const conditions = ['1 = 1'];
  const binds = {};

  const scopeClause = buildTeamScopeClause(reqUser, 'u', 't', binds);
  if (scopeClause) {
    conditions.push(scopeClause.replace(/^AND\s+/, ''));
  }

  if (fromDate) {
    binds.from_date = fromDate;
    conditions.push(`TRUNC(CAST(pc.capture_time AS DATE)) >= TO_DATE(:from_date, 'YYYY-MM-DD')`);
  }
  if (toDate) {
    binds.to_date = toDate;
    conditions.push(`TRUNC(CAST(pc.capture_time AS DATE)) <= TO_DATE(:to_date, 'YYYY-MM-DD')`);
  }
  if (mpoId) {
    binds.filter_mpo_id = mpoId;
    conditions.push('pc.mpo_id = :filter_mpo_id');
  }

  const res = await connection.execute(
    `SELECT pc.prescription_id,
            pc.visit_id,
            pc.mpo_id,
            u.sap_employee_code AS employee_code,
            u.full_name AS mpo_name,
            pc.doctor_id,
            d.title AS doctor_title,
            d.full_name AS doctor_full_name,
            d.degree,
            d.specialty,
            d.designation,
            d.is_qualified,
            d.hospital_name AS chamber_name,
            d.chamber_address,
            t.territory_name,
            pc.image_url,
            TO_CHAR(pc.capture_time, 'YYYY-MM-DD') AS capture_date,
            TO_CHAR(pc.capture_time, 'YYYY-MM-DD"T"HH24:MI:SS') AS capture_time,
            pi.product_id,
            COALESCE(pi.medicine_name, TRIM(p.brand_name || ' ' || NVL(p.strength_dosage, ''))) AS medicine_name,
            p.brand_name,
            pi.quantity
     FROM prescription_captures pc
     JOIN prescription_items pi ON pc.prescription_id = pi.prescription_id
     LEFT JOIN products p ON pi.product_id = p.product_id
     JOIN mpo_users u ON pc.mpo_id = u.mpo_id
     JOIN doctors d ON pc.doctor_id = d.doctor_id
     LEFT JOIN territories t ON COALESCE(d.territory_id, u.territory_id) = t.territory_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY pc.capture_time DESC, pi.rx_item_id ASC`,
    binds,
    OUT_OBJ
  );

  return res.rows;
}

// ============================================================================
// 4. GET /api/v1/reports/brand-call-summary
// ============================================================================
router.get('/brand-call-summary', async (req, res) => {
  let fromDate = null;
  let toDate = null;
  let mpoId = null;
  try {
    fromDate = parseYmdParam(req.query?.from_date, 'from_date');
    toDate = parseYmdParam(req.query?.to_date, 'to_date');
    mpoId = parseOptionalPositiveInt(req.query?.mpo_id, 'mpo_id');
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const searchTerm = isNonEmptyString(req.query?.search) ? req.query.search.trim() : '';
  const includeZero = String(req.query?.include_zero || '').toLowerCase() === 'true';

  let connection;
  try {
    connection = await getConnection();
    const [productCatalog, visits, rxTagRows] = await Promise.all([
      loadProductCatalog(connection),
      fetchScopedVisitsReportData(connection, req.user, {
        fromDate,
        toDate,
        mpoId,
        orderDir: 'DESC',
      }),
      fetchScopedStandaloneRx(connection, req.user, { fromDate, toDate, mpoId }),
    ]);

    const statsByProductId = new Map();
    for (const prod of productCatalog.catalog) {
      statsByProductId.set(prod.product_id, {
        ...prod,
        visitIds: new Set(),
        qualifiedVisitIds: new Set(),
        nonQualifiedVisitIds: new Set(),
        rxIds: new Set(),
        qualifiedRxIds: new Set(),
        nonQualifiedRxIds: new Set(),
        doctorIds: new Set(),
      });
    }

    // Aggregate Detailed Calls per product (deduped per visit_id)
    for (const v of visits) {
      const detailedProducts = extractDetailedProductsForVisit(v, productCatalog);
      for (const prod of detailedProducts) {
        const entry = statsByProductId.get(prod.product_id);
        if (!entry) continue;
        entry.visitIds.add(v.visit_id);
        entry.doctorIds.add(v.doctor_id);
        if (v.is_qualified) {
          entry.qualifiedVisitIds.add(v.visit_id);
        } else {
          entry.nonQualifiedVisitIds.add(v.visit_id);
        }
      }
    }

    // Aggregate Rx Tags per product (distinct PRESCRIPTION_ID in date range)
    for (const r of rxTagRows) {
      const prod = resolveProductFromRef(
        r.PRODUCT_ID,
        r.BRAND_NAME || r.MEDICINE_NAME,
        productCatalog
      );
      if (!prod) continue;
      const entry = statsByProductId.get(prod.product_id);
      if (!entry) continue;

      const qualified = isDoctorQualified(r.IS_QUALIFIED, r.DEGREE);
      entry.rxIds.add(r.PRESCRIPTION_ID);
      entry.doctorIds.add(r.DOCTOR_ID);
      if (qualified) {
        entry.qualifiedRxIds.add(r.PRESCRIPTION_ID);
      } else {
        entry.nonQualifiedRxIds.add(r.PRESCRIPTION_ID);
      }
    }

    const items = Array.from(statsByProductId.values())
      .map((entry) => ({
        product_id: entry.product_id,
        sap_material_code: entry.sap_material_code,
        brand_name: entry.brand_name,
        strength_dosage: entry.strength_dosage,
        generic_name: entry.generic_name,
        total_calls: entry.visitIds.size,
        unique_doctors: entry.doctorIds.size,
        total_rx: entry.rxIds.size,
        qualified_calls: entry.qualifiedVisitIds.size,
        non_qualified_calls: entry.nonQualifiedVisitIds.size,
        qualified_rx: entry.qualifiedRxIds.size,
        non_qualified_rx: entry.nonQualifiedRxIds.size,
        _doctorIds: entry.doctorIds,
      }))
      .filter((row) => includeZero || row.total_calls > 0 || row.total_rx > 0)
      .filter((row) =>
        matchesSearchText(
          [row.brand_name, row.generic_name, row.sap_material_code],
          searchTerm
        )
      )
      .sort((a, b) => {
        if (b.total_calls !== a.total_calls) return b.total_calls - a.total_calls;
        if (b.total_rx !== a.total_rx) return b.total_rx - a.total_rx;
        return a.brand_name.localeCompare(b.brand_name);
      });

    const unionDoctors = new Set();
    let totalCalls = 0;
    let totalRx = 0;
    for (const row of items) {
      totalCalls += row.total_calls;
      totalRx += row.total_rx;
      for (const did of row._doctorIds) unionDoctors.add(did);
    }

    res.json({
      success: true,
      totals: {
        total_brands_active: items.length,
        total_calls: totalCalls,
        total_rx: totalRx,
        unique_doctors: unionDoctors.size,
      },
      items: items.map(({ _doctorIds, ...rest }) => rest),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to load brand call summary',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// ============================================================================
// 5. GET /api/v1/reports/brand-call-details
// ============================================================================
router.get('/brand-call-details', async (req, res) => {
  let fromDate = null;
  let toDate = null;
  let productId = null;
  let mpoId = null;
  let qualifiedFilter = 'ALL';
  try {
    fromDate = parseYmdParam(req.query?.from_date, 'from_date');
    toDate = parseYmdParam(req.query?.to_date, 'to_date');
    productId = parseOptionalPositiveInt(req.query?.product_id, 'product_id');
    mpoId = parseOptionalPositiveInt(req.query?.mpo_id, 'mpo_id');
    qualifiedFilter = parseQualifiedFilter(req.query?.qualified);
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  const searchTerm = isNonEmptyString(req.query?.search) ? req.query.search.trim() : '';

  let connection;
  try {
    connection = await getConnection();
    const [productCatalog, visits, rxTagRows] = await Promise.all([
      loadProductCatalog(connection),
      fetchScopedVisitsReportData(connection, req.user, {
        fromDate,
        toDate,
        mpoId,
        orderDir: 'DESC',
      }),
      fetchScopedStandaloneRx(connection, req.user, { fromDate, toDate, mpoId }),
    ]);

    const detailRows = [];
    const coveredPrescriptionIds = new Set();

    // 1. Inspect every visit and attach brand rows for detailed and/or Rx-tagged products
    for (const v of visits) {
      const detailedMap = new Map();
      for (const prod of extractDetailedProductsForVisit(v, productCatalog)) {
        detailedMap.set(prod.product_id, prod);
      }

      const rxMapByProductId = new Map();
      for (const rx of v.prescriptions) {
        if (rx.prescription_id && !String(rx.prescription_id).startsWith('call-')) {
          coveredPrescriptionIds.add(rx.prescription_id);
        }
        for (const item of rx._rawItems || []) {
          const prod = resolveProductFromRef(
            item.product_id,
            item.brand_name || item.medicine_name,
            productCatalog
          );
          if (!prod) continue;
          const rxList = rxMapByProductId.get(prod.product_id) || new Map();
          rxList.set(rx.prescription_id, rx);
          rxMapByProductId.set(prod.product_id, rxList);
        }
      }

      const allBrandIds = new Set([...detailedMap.keys(), ...rxMapByProductId.keys()]);
      for (const pid of allBrandIds) {
        if (productId !== null && pid !== productId) continue;

        const prod = detailedMap.get(pid) || productCatalog.byId.get(pid);
        if (!prod) continue;

        const isDetailed = detailedMap.has(pid);
        const matchingRxMap = rxMapByProductId.get(pid);
        const matchingPrescriptions = matchingRxMap ? Array.from(matchingRxMap.values()) : [];
        const isTaggedInRx = matchingPrescriptions.length > 0;

        const source =
          isDetailed && isTaggedInRx
            ? 'BOTH'
            : isDetailed
              ? 'DETAILED_IN_CALL'
              : 'TAGGED_IN_RX';

        detailRows.push({
          visit_date: v.visit_date,
          call_time: v.check_in_time,
          visit_id: v.visit_id,
          product_id: prod.product_id,
          brand_name: prod.brand_name,
          doctor_id: v.doctor_id,
          doctor_name: v.doctor_name,
          degree: v.degree,
          specialty: v.specialty,
          designation: v.designation,
          is_qualified: v.is_qualified,
          chamber_name: v.chamber_name,
          chamber_address: v.chamber_address,
          mpo_id: v.mpo_id,
          mpo_name: v.mpo_name,
          territory_name: v.territory_name,
          source,
          rx_count: matchingPrescriptions.length,
          prescriptions: stripInternalPrescriptionFields(matchingPrescriptions),
        });
      }
    }

    // 2. Include any unattached Rx captures in the date range that didn't link to a visit
    const unattachedByKey = new Map();
    for (const r of rxTagRows) {
      if (coveredPrescriptionIds.has(r.PRESCRIPTION_ID)) continue;
      const prod = resolveProductFromRef(
        r.PRODUCT_ID,
        r.BRAND_NAME || r.MEDICINE_NAME,
        productCatalog
      );
      if (!prod) continue;
      if (productId !== null && prod.product_id !== productId) continue;

      const rowKey = `${prod.product_id}|${r.MPO_ID}|${r.DOCTOR_ID}|${r.CAPTURE_DATE}`;
      if (!unattachedByKey.has(rowKey)) {
        unattachedByKey.set(rowKey, {
          visit_date: r.CAPTURE_DATE,
          call_time: r.CAPTURE_TIME,
          visit_id: `rx-${r.PRESCRIPTION_ID}`,
          product_id: prod.product_id,
          brand_name: prod.brand_name,
          doctor_id: r.DOCTOR_ID,
          doctor_name: formatDoctorDisplayName(r.DOCTOR_TITLE, r.DOCTOR_FULL_NAME),
          degree: r.DEGREE || null,
          specialty: r.SPECIALTY || null,
          designation: r.DESIGNATION || null,
          is_qualified: isDoctorQualified(r.IS_QUALIFIED, r.DEGREE),
          chamber_name: r.CHAMBER_NAME || null,
          chamber_address: r.CHAMBER_ADDRESS || null,
          mpo_id: r.MPO_ID,
          mpo_name: r.MPO_NAME,
          territory_name: r.TERRITORY_NAME || null,
          source: 'TAGGED_IN_RX',
          rxMap: new Map(),
        });
      }

      const group = unattachedByKey.get(rowKey);
      if (!group.rxMap.has(r.PRESCRIPTION_ID)) {
        group.rxMap.set(r.PRESCRIPTION_ID, {
          prescription_id: r.PRESCRIPTION_ID,
          image_url: r.IMAGE_URL || null,
          capture_time: r.CAPTURE_TIME || null,
          items: [],
        });
      }
      group.rxMap.get(r.PRESCRIPTION_ID).items.push({
        product_id: r.PRODUCT_ID ?? null,
        medicine_name: r.MEDICINE_NAME || null,
        quantity: Number(r.QUANTITY || 1),
      });
    }

    for (const group of unattachedByKey.values()) {
      const prescriptions = Array.from(group.rxMap.values());
      detailRows.push({
        visit_date: group.visit_date,
        call_time: group.call_time,
        visit_id: group.visit_id,
        product_id: group.product_id,
        brand_name: group.brand_name,
        doctor_id: group.doctor_id,
        doctor_name: group.doctor_name,
        degree: group.degree,
        specialty: group.specialty,
        designation: group.designation,
        is_qualified: group.is_qualified,
        chamber_name: group.chamber_name,
        chamber_address: group.chamber_address,
        mpo_id: group.mpo_id,
        mpo_name: group.mpo_name,
        territory_name: group.territory_name,
        source: group.source,
        rx_count: prescriptions.length,
        prescriptions,
      });
    }

    const filtered = detailRows
      .filter((row) => {
        if (qualifiedFilter === 'QUALIFIED' && !row.is_qualified) return false;
        if (qualifiedFilter === 'NON_QUALIFIED' && row.is_qualified) return false;
        return matchesSearchText(
          [row.doctor_name, row.mpo_name, row.chamber_name, row.brand_name],
          searchTerm
        );
      })
      .sort((a, b) => {
        const tDiff = new Date(b.call_time || b.visit_date || 0).getTime() - new Date(a.call_time || a.visit_date || 0).getTime();
        if (tDiff !== 0) return tDiff;
        return a.brand_name.localeCompare(b.brand_name);
      });

    const uniqueDoctors = new Set(filtered.map((r) => r.doctor_id));
    const uniqueCallIds = new Set();
    const qualifiedCallIds = new Set();
    const nonQualifiedCallIds = new Set();
    const uniqueRxIds = new Set();

    for (const row of filtered) {
      if (row.source === 'DETAILED_IN_CALL' || row.source === 'BOTH') {
        uniqueCallIds.add(row.visit_id);
        if (row.is_qualified) qualifiedCallIds.add(row.visit_id);
        else nonQualifiedCallIds.add(row.visit_id);
      }
      for (const rx of row.prescriptions) {
        uniqueRxIds.add(rx.prescription_id);
      }
    }

    res.json({
      success: true,
      summary: {
        total_calls: uniqueCallIds.size,
        unique_doctors: uniqueDoctors.size,
        total_rx: uniqueRxIds.size,
        qualified_calls: qualifiedCallIds.size,
        non_qualified_calls: nonQualifiedCallIds.size,
      },
      items: filtered,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to load brand call details',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

export default router;
