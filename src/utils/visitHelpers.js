import crypto from 'crypto';
import oracledb from 'oracledb';
import { closeConnection, getConnection, safeRollback } from '../config/db.js';
import { AUDIT_ACTIONS, detectSourcePlatform, logActivity } from './auditLogger.js';
import {
  isNonEmptyString,
  normalizePromotionalItems,
  normalizeTargetBrands,
  parseCoordinate,
  safeJsonParseArray,
  toNullableNumber,
  validateGpsAccuracy,
} from './doctorHelpers.js';
import { resolvePhotoUrl, upload } from './uploadHelper.js';

const VALID_VISIT_SHIFTS = ['MORNING', 'EVENING'];

export function parseDateValue(value, fieldName, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`${fieldName} is required`);
    return null;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid date for ${fieldName}`);
  }
  return parsed;
}

export function parseVisitShift(value) {
  if (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    return null;
  }
  const normalized = String(value).trim().toUpperCase();
  if (!VALID_VISIT_SHIFTS.includes(normalized)) {
    throw new Error(`Invalid visit_shift. Allowed values: Morning, Evening`);
  }
  return normalized;
}

function formatDoctorDisplayName(title, fullName) {
  const rawName = String(fullName || '').trim();
  const rawTitle = String(title || '').trim();
  if (!rawTitle) return rawName;
  return rawName.toLowerCase().startsWith(rawTitle.toLowerCase())
    ? rawName
    : `${rawTitle} ${rawName}`.trim();
}

function buildInClause(values, prefix, bindsObj) {
  return values.map((val, idx) => {
    const key = `${prefix}${idx}`;
    bindsObj[key] = val;
    return `:${key}`;
  });
}

async function hydratePromoItemNames(connection, itemLists) {
  const missingIds = new Set();
  for (const list of itemLists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || isNonEmptyString(item.name)) continue;
      const giftId = toNullableNumber(item.gift_id ?? item.item_id);
      if (Number.isInteger(giftId) && giftId > 0) {
        missingIds.add(giftId);
      }
    }
  }
  if (missingIds.size === 0) return;

  const binds = {};
  const placeholders = buildInClause(Array.from(missingIds), 'gid', binds);
  const res = await connection.execute(
    `SELECT gift_id, gift_name FROM promotional_items WHERE gift_id IN (${placeholders.join(', ')})`,
    binds,
    { outFormat: oracledb.OUT_FORMAT_OBJECT }
  );

  const nameById = new Map();
  for (const row of res.rows) {
    if (isNonEmptyString(row.GIFT_NAME)) {
      nameById.set(Number(row.GIFT_ID), row.GIFT_NAME.trim());
    }
  }

  for (const list of itemLists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || isNonEmptyString(item.name)) continue;
      const giftId = toNullableNumber(item.gift_id ?? item.item_id);
      if (Number.isInteger(giftId) && nameById.has(giftId)) {
        item.name = nameById.get(giftId);
      }
    }
  }
}

async function getDoctorDisplayName(connection, doctorId) {
  const res = await connection.execute(
    `SELECT title, full_name FROM doctors WHERE doctor_id = :doctor_id`,
    { doctor_id: Number(doctorId) }
  );
  if (res.rows.length === 0) {
    return `Doctor #${doctorId}`;
  }
  return formatDoctorDisplayName(res.rows[0].TITLE, res.rows[0].FULL_NAME) || `Doctor #${doctorId}`;
}

// Insert a single Doctor Call / visit into visit_logs inside a transaction
export async function insertSingleVisit(
  connection,
  reqUser,
  rawVisit,
  { sourcePlatform = 'APP', uploadedPrescriptionUrl = null } = {}
) {
  const { mpo_id, role, territory_id } = reqUser;

  if (!rawVisit || typeof rawVisit !== 'object') {
    throw new Error('Visit payload must be an object');
  }

  const doctorId = Number(rawVisit.doctor_id);
  if (!Number.isInteger(doctorId) || doctorId <= 0) {
    throw new Error('Valid doctor_id is required');
  }

  const visitId = isNonEmptyString(rawVisit.visit_id)
    ? rawVisit.visit_id.trim()
    : crypto.randomUUID();

  // Idempotency check: skip duplicate client-generated visit_id
  const existing = await connection.execute(
    `SELECT COUNT(*) AS cnt FROM visit_logs WHERE visit_id = :visit_id`,
    { visit_id: visitId }
  );
  if (existing.rows[0].CNT > 0) {
    return { visit_id: visitId, deduplicated: true };
  }

  // Verify doctor is approved (no tour-plan lock checks!)
  const docRes = await connection.execute(
    `SELECT doctor_id, territory_id, approval_status
     FROM doctors
     WHERE doctor_id = :doctor_id`,
    { doctor_id: doctorId }
  );
  if (docRes.rows.length === 0) {
    throw new Error(`Doctor ID ${doctorId} not found`);
  }
  const docStatus = String(docRes.rows[0].APPROVAL_STATUS || '').toUpperCase();
  if (!['ACTIVE', 'APPROVED'].includes(docStatus)) {
    throw new Error('Cannot log call for an unapproved doctor');
  }

  // Resolve and validate chamber_id if sent, otherwise pick primary approved chamber if available
  let chamberId = toNullableNumber(rawVisit.chamber_id);
  if (chamberId !== null) {
    if (!Number.isInteger(chamberId) || chamberId <= 0) {
      throw new Error('Invalid chamber_id');
    }
    const chRes = await connection.execute(
      `SELECT chamber_id, status FROM doctor_chambers WHERE chamber_id = :chamber_id AND doctor_id = :doctor_id`,
      { chamber_id: chamberId, doctor_id: doctorId }
    );
    if (chRes.rows.length === 0) {
      throw new Error(`Chamber ID ${chamberId} not found for Doctor ID ${doctorId}`);
    }
    if (String(chRes.rows[0].STATUS || '').toUpperCase() !== 'APPROVED') {
      throw new Error('Selected chamber is not approved yet');
    }
  } else {
    const defaultChRes = await connection.execute(
      `SELECT chamber_id
       FROM doctor_chambers
       WHERE doctor_id = :doctor_id AND UPPER(status) = 'APPROVED'
       ORDER BY chamber_id ASC
       FETCH FIRST 1 ROW ONLY`,
      { doctor_id: doctorId }
    );
    chamberId = defaultChRes.rows[0]?.CHAMBER_ID ?? null;
  }

  const visitDateObj =
    parseDateValue(rawVisit.visit_date, 'visit_date', false) || new Date();
  const visitShift = parseVisitShift(rawVisit.visit_shift ?? rawVisit.visiting_shift ?? rawVisit.shift);
  const checkInObj =
    parseDateValue(
      rawVisit.check_in_time ?? rawVisit.gps_timestamp,
      'check_in_time'
    ) || visitDateObj;
  const checkOutObj =
    parseDateValue(rawVisit.check_out_time, 'check_out_time') || checkInObj;

  const checkInLat =
    parseCoordinate(rawVisit.gps_lat ?? rawVisit.check_in_lat ?? rawVisit.latitude, -90, 90) ?? 0;
  const checkInLng =
    parseCoordinate(rawVisit.gps_lng ?? rawVisit.check_in_lng ?? rawVisit.longitude, -180, 180) ?? 0;
  const gpsAccuracy = validateGpsAccuracy(rawVisit.gps_accuracy);
  const gpsLocationName = isNonEmptyString(rawVisit.gps_location_name)
    ? rawVisit.gps_location_name.trim().slice(0, 290)
    : null;
  const gpsTimestamp = isNonEmptyString(rawVisit.gps_timestamp)
    ? rawVisit.gps_timestamp.trim().slice(0, 55)
    : checkInObj.toISOString();

  const targetBrands = normalizeTargetBrands(
    rawVisit.target_brands ?? rawVisit.target_brands_json
  );
  const targetBrandsJson =
    targetBrands.length > 0 ? JSON.stringify(targetBrands) : null;

  // Accept promotional_items directly from master list (no stock allocation gate)
  const promoItemsInput = normalizePromotionalItems(
    rawVisit.promotional_items ??
      rawVisit.promotional_items_json ??
      rawVisit.gift_items
  );
  await hydratePromoItemNames(connection, [promoItemsInput]);
  const promoItemsJson =
    promoItemsInput.length > 0 ? JSON.stringify(promoItemsInput) : null;

  const prescriptionPhotoUrl =
    uploadedPrescriptionUrl ||
    (isNonEmptyString(rawVisit.prescription_photo_url)
      ? rawVisit.prescription_photo_url.trim()
      : null);

  await connection.execute(
    `INSERT INTO visit_logs (
       visit_id, mpo_id, doctor_id, chamber_id, visit_date, visit_shift,
       check_in_time, check_out_time, check_in_lat, check_in_lng,
       gps_location_name, gps_accuracy, gps_timestamp,
       distance_meters, remarks, gift_image_url, prescription_photo_url,
       target_brands_json, promotional_items_json, sap_sync_status
     ) VALUES (
       :visit_id, :mpo_id, :doctor_id, :chamber_id, :visit_date, :visit_shift,
       :check_in_time, :check_out_time, :check_in_lat, :check_in_lng,
       :gps_location_name, :gps_accuracy, :gps_timestamp,
       :distance_meters, :remarks, :gift_image_url, :prescription_photo_url,
       :target_brands_json, :promotional_items_json, 'PENDING'
     )`,
    {
      visit_id: visitId,
      mpo_id,
      doctor_id: doctorId,
      chamber_id: chamberId,
      visit_date: visitDateObj,
      visit_shift: visitShift,
      check_in_time: checkInObj,
      check_out_time: checkOutObj,
      check_in_lat: checkInLat,
      check_in_lng: checkInLng,
      gps_location_name: gpsLocationName,
      gps_accuracy: gpsAccuracy,
      gps_timestamp: gpsTimestamp,
      distance_meters: toNullableNumber(rawVisit.distance_meters),
      remarks: isNonEmptyString(rawVisit.remarks) ? rawVisit.remarks.trim() : null,
      gift_image_url: isNonEmptyString(rawVisit.gift_image_url)
        ? rawVisit.gift_image_url.trim()
        : null,
      prescription_photo_url: prescriptionPhotoUrl,
      target_brands_json: targetBrandsJson,
      promotional_items_json: promoItemsJson,
    },
    { autoCommit: false }
  );

  // Legacy visit_items + sample stock deduction when product items array is sent
  const visitItems = safeJsonParseArray(rawVisit.items);
  for (const item of visitItems) {
    if (!item?.product_id) continue;
    const sampleQty = Math.max(0, Number(item.sample_qty_given) || 0);

    await connection.execute(
      `INSERT INTO visit_items (
         visit_id, product_id, is_detailed, sample_qty_given, gift_item_name
       ) VALUES (
         :visit_id, :product_id, :is_detailed, :sample_qty_given, :gift_item_name
       )`,
      {
        visit_id: visitId,
        product_id: Number(item.product_id),
        is_detailed: item.is_detailed ? 1 : 0,
        sample_qty_given: sampleQty,
        gift_item_name: item.gift_item_name || null,
      },
      { autoCommit: false }
    );

    if (sampleQty > 0) {
      await connection.execute(
        `UPDATE mpo_sample_stocks
         SET available_qty = GREATEST(0, available_qty - :qty)
         WHERE mpo_id = :mpo_id AND product_id = :product_id`,
        {
          qty: sampleQty,
          mpo_id,
          product_id: Number(item.product_id),
        },
        { autoCommit: false }
      );
    }
  }

  // Record promotional/gift items in visit_gift_items when numeric item_id/gift_id matches promotional_items
  // Never blocks if stock allocation is absent or zero
  for (const promo of promoItemsInput) {
    const giftId = toNullableNumber(promo.gift_id ?? promo.item_id);
    if (!Number.isInteger(giftId) || giftId <= 0) continue;

    const existsGift = await connection.execute(
      `SELECT COUNT(*) AS cnt FROM promotional_items WHERE gift_id = :gift_id`,
      { gift_id: giftId }
    );
    if (Number(existsGift.rows[0]?.CNT || 0) === 0) continue;

    await connection.execute(
      `INSERT INTO visit_gift_items (visit_id, gift_id, qty_given)
       VALUES (:visit_id, :gift_id, :qty_given)`,
      {
        visit_id: visitId,
        gift_id: giftId,
        qty_given: promo.quantity,
      },
      { autoCommit: false }
    );

    await connection.execute(
      `UPDATE mpo_gift_stocks
       SET available_qty = GREATEST(0, available_qty - :qty),
           updated_at = SYSTIMESTAMP
       WHERE mpo_id = :mpo_id AND gift_id = :gift_id`,
      {
        qty: promo.quantity,
        mpo_id,
        gift_id: giftId,
      },
      { autoCommit: false }
    );
  }

  const doctorName = await getDoctorDisplayName(connection, doctorId);
  const shiftLabel = visitShift || 'CHAMBER';

  await logActivity({
    conn: connection,
    actorId: mpo_id,
    actorRole: role,
    sourcePlatform,
    actionType: AUDIT_ACTIONS.DOCTOR_CALL,
    entityType: 'DOCTOR',
    entityId: doctorId,
    territoryId: territory_id || docRes.rows[0].TERRITORY_ID || null,
    description: `Completed ${shiftLabel} Doctor Call with ${doctorName}`,
  });

  await connection.commit();
  return {
    visit_id: visitId,
    doctor_id: doctorId,
    chamber_id: chamberId,
    visit_shift: visitShift,
    prescription_photo_url: prescriptionPhotoUrl,
    deduplicated: false,
  };
}

// Fetch Doctor Calls / Visit Logs scoped by role & optional filters
export async function queryVisitsList(connection, reqUser, queryParams = {}) {
  const {
    today_only,
    mpo_id: filterMpoId,
    doctor_id: filterDoctorId,
    chamber_id: filterChamberId,
    shift: filterShift,
    from_date: fromDate,
    to_date: toDate,
    limit: rawLimit,
  } = queryParams;

  const conditions = ['1 = 1'];
  const rxConditions = ['1 = 1'];
  const binds = {};

  if (reqUser.role === 'MPO') {
    conditions.push('vl.mpo_id = :requester_mpo_id');
    rxConditions.push('pc.mpo_id = :requester_mpo_id');
    binds.requester_mpo_id = reqUser.mpo_id;
  } else if (reqUser.role === 'MANAGER') {
    conditions.push('(u.manager_id = :requester_mpo_id OR vl.mpo_id = :requester_mpo_id)');
    rxConditions.push('(u.manager_id = :requester_mpo_id OR pc.mpo_id = :requester_mpo_id)');
    binds.requester_mpo_id = reqUser.mpo_id;
  }

  if (today_only === 'true' || today_only === '1') {
    conditions.push(`(
      TRUNC(CAST(vl.created_at AT TIME ZONE 'Asia/Dhaka' AS DATE)) = TRUNC(CAST(SYSTIMESTAMP AT TIME ZONE 'Asia/Dhaka' AS DATE))
      OR TRUNC(vl.visit_date) = TRUNC(CAST(SYSTIMESTAMP AT TIME ZONE 'Asia/Dhaka' AS DATE))
    )`);
    rxConditions.push(`(
      TRUNC(CAST(pc.created_at AT TIME ZONE 'Asia/Dhaka' AS DATE)) = TRUNC(CAST(SYSTIMESTAMP AT TIME ZONE 'Asia/Dhaka' AS DATE))
      OR TRUNC(CAST(pc.capture_time AT TIME ZONE 'Asia/Dhaka' AS DATE)) = TRUNC(CAST(SYSTIMESTAMP AT TIME ZONE 'Asia/Dhaka' AS DATE))
    )`);
  }

  if (filterMpoId && reqUser.role !== 'MPO') {
    const parsed = Number(filterMpoId);
    if (Number.isInteger(parsed) && parsed > 0) {
      conditions.push('vl.mpo_id = :filter_mpo_id');
      rxConditions.push('pc.mpo_id = :filter_mpo_id');
      binds.filter_mpo_id = parsed;
    }
  }

  if (filterDoctorId) {
    const parsed = Number(filterDoctorId);
    if (Number.isInteger(parsed) && parsed > 0) {
      conditions.push('vl.doctor_id = :filter_doctor_id');
      rxConditions.push('pc.doctor_id = :filter_doctor_id');
      binds.filter_doctor_id = parsed;
    }
  }

  if (filterChamberId) {
    const parsed = Number(filterChamberId);
    if (Number.isInteger(parsed) && parsed > 0) {
      conditions.push('vl.chamber_id = :filter_chamber_id');
      binds.filter_chamber_id = parsed;
    }
  }

  if (isNonEmptyString(filterShift)) {
    conditions.push('UPPER(vl.visit_shift) = :filter_shift');
    binds.filter_shift = filterShift.trim().toUpperCase();
  }

  if (isNonEmptyString(fromDate)) {
    binds.from_date = parseDateValue(fromDate, 'from_date');
    conditions.push('TRUNC(vl.visit_date) >= TRUNC(:from_date)');
    rxConditions.push('TRUNC(CAST(pc.capture_time AS DATE)) >= TRUNC(:from_date)');
  }

  if (isNonEmptyString(toDate)) {
    binds.to_date = parseDateValue(toDate, 'to_date');
    conditions.push('TRUNC(vl.visit_date) <= TRUNC(:to_date)');
    rxConditions.push('TRUNC(CAST(pc.capture_time AS DATE)) <= TRUNC(:to_date)');
  }

  const limit = Math.min(200, Math.max(1, Number(rawLimit) || 100));
  binds.fetch_limit = limit;

  const result = await connection.execute(
    `SELECT vl.visit_id,
            vl.mpo_id,
            u.sap_employee_code AS mpo_username,
            u.full_name AS mpo_name,
            vl.doctor_id,
            d.title AS doctor_title,
            d.full_name AS doctor_full_name,
            d.degree AS doctor_degree,
            d.specialty AS doctor_specialty,
            d.doctor_class,
            d.designation AS doctor_designation,
            COALESCE(d.phone_number, d.mobile) AS doctor_phone,
            vl.chamber_id,
            dc.chamber_type,
            COALESCE(dc.chamber_name, d.hospital_name) AS chamber_name,
            COALESCE(dc.chamber_address, d.chamber_address) AS chamber_address,
            dc.chamber_category,
            t.territory_id,
            t.territory_name,
            TO_CHAR(vl.visit_date, 'YYYY-MM-DD') AS visit_date,
            TO_CHAR(vl.check_in_time, 'YYYY-MM-DD"T"HH24:MI:SS') AS check_in_time,
            vl.visit_shift,
            vl.check_in_lat,
            vl.check_in_lng,
            vl.gps_location_name,
            vl.gps_accuracy,
            vl.gps_timestamp,
            vl.distance_meters,
            vl.remarks,
            vl.gift_image_url,
            vl.prescription_photo_url,
            vl.target_brands_json,
            vl.promotional_items_json,
            vl.sap_sync_status,
            vl.sap_doc_number,
            vl.created_at
     FROM visit_logs vl
     JOIN mpo_users u ON vl.mpo_id = u.mpo_id
     JOIN doctors d ON vl.doctor_id = d.doctor_id
     LEFT JOIN doctor_chambers dc ON vl.chamber_id = dc.chamber_id
     LEFT JOIN territories t ON COALESCE(dc.territory_id, d.territory_id) = t.territory_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY vl.created_at DESC
     FETCH FIRST :fetch_limit ROWS ONLY`,
    binds,
    { outFormat: oracledb.OUT_FORMAT_OBJECT }
  );

  // Hydrate legacy gift items when promotional_items_json is null
  const legacyVisitIds = result.rows
    .filter((r) => !r.PROMOTIONAL_ITEMS_JSON)
    .map((r) => r.VISIT_ID);

  const legacyGiftsByVisit = new Map();
  if (legacyVisitIds.length > 0) {
    const giftBinds = {};
    const placeholders = buildInClause(legacyVisitIds, 'vid', giftBinds);
    const giftRes = await connection.execute(
      `SELECT vgi.visit_id, vgi.gift_id AS item_id, pi.gift_name AS name, vgi.qty_given AS quantity
       FROM visit_gift_items vgi
       JOIN promotional_items pi ON vgi.gift_id = pi.gift_id
       WHERE vgi.visit_id IN (${placeholders.join(', ')})`,
      giftBinds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    for (const g of giftRes.rows) {
      const list = legacyGiftsByVisit.get(g.VISIT_ID) || [];
      list.push({
        item_id: g.ITEM_ID,
        gift_id: g.ITEM_ID,
        name: g.NAME,
        quantity: Number(g.QUANTITY || 1),
      });
      legacyGiftsByVisit.set(g.VISIT_ID, list);
    }
  }

  // Batch-fetch Capture Rx rows linked by visit_id OR same (mpo_id, doctor_id, visit_date)
  const attachedRxByVisitId = new Map();
  const allPrescriptionIds = new Set();

  if (result.rows.length > 0) {
    const visitIds = [...new Set(result.rows.map((r) => r.VISIT_ID))];
    const mpoIds = [...new Set(result.rows.map((r) => r.MPO_ID))];
    const doctorIds = [...new Set(result.rows.map((r) => r.DOCTOR_ID))];

    const rxMatchBinds = {};
    const vPlaceholders = buildInClause(visitIds, 'vx', rxMatchBinds);
    const mPlaceholders = buildInClause(mpoIds, 'mx', rxMatchBinds);
    const dPlaceholders = buildInClause(doctorIds, 'dx', rxMatchBinds);

    const attachedRxRes = await connection.execute(
      `SELECT pc.prescription_id,
              pc.mpo_id,
              pc.doctor_id,
              pc.visit_id,
              pc.pharmacy_name,
              pc.image_url,
              TO_CHAR(pc.capture_time, 'YYYY-MM-DD') AS capture_date,
              TO_CHAR(pc.capture_time, 'YYYY-MM-DD"T"HH24:MI:SS') AS capture_time
       FROM prescription_captures pc
       WHERE pc.visit_id IN (${vPlaceholders.join(', ')})
          OR (
            pc.visit_id IS NULL
            AND pc.mpo_id IN (${mPlaceholders.join(', ')})
            AND pc.doctor_id IN (${dPlaceholders.join(', ')})
          )
       ORDER BY pc.capture_time DESC`,
      rxMatchBinds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    // Map latest returned visit per (mpo_id, doctor_id, visit_date) for NULL visit_id fallback
    const latestVisitByTuple = new Map();
    for (const vRow of result.rows) {
      const tupleKey = `${vRow.MPO_ID}|${vRow.DOCTOR_ID}|${vRow.VISIT_DATE}`;
      if (!latestVisitByTuple.has(tupleKey)) {
        latestVisitByTuple.set(tupleKey, vRow.VISIT_ID);
      }
    }

    for (const rxRow of attachedRxRes.rows) {
      const targetVisitId =
        rxRow.VISIT_ID ||
        latestVisitByTuple.get(`${rxRow.MPO_ID}|${rxRow.DOCTOR_ID}|${rxRow.CAPTURE_DATE}`) ||
        null;
      if (!targetVisitId) continue;

      const list = attachedRxByVisitId.get(targetVisitId) || [];
      list.push(rxRow);
      attachedRxByVisitId.set(targetVisitId, list);
      if (rxRow.PRESCRIPTION_ID) {
        allPrescriptionIds.add(rxRow.PRESCRIPTION_ID);
      }
    }
  }

  // Query standalone Rx captures (visit_id IS NULL and no matching same-day visit)
  // Skip standalone Rx rows only when caller explicitly filters by chamber_id or visit_shift
  let standaloneRxRows = [];
  if (!filterChamberId && !isNonEmptyString(filterShift)) {
    const standaloneBinds = { ...binds };
    delete standaloneBinds.filter_chamber_id;
    delete standaloneBinds.filter_shift;

    const standaloneRes = await connection.execute(
      `SELECT pc.prescription_id,
              pc.mpo_id,
              u.sap_employee_code AS mpo_username,
              u.full_name AS mpo_name,
              pc.doctor_id,
              d.title AS doctor_title,
              d.full_name AS doctor_full_name,
              d.degree AS doctor_degree,
              d.specialty AS doctor_specialty,
              d.doctor_class,
              d.designation AS doctor_designation,
              COALESCE(d.phone_number, d.mobile) AS doctor_phone,
              d.hospital_name AS chamber_name,
              d.chamber_address,
              t.territory_id,
              t.territory_name,
              pc.pharmacy_name,
              pc.image_url,
              TO_CHAR(pc.capture_time, 'YYYY-MM-DD') AS visit_date,
              TO_CHAR(pc.capture_time, 'YYYY-MM-DD"T"HH24:MI:SS') AS capture_time,
              pc.capture_lat,
              pc.capture_lng,
              pc.sap_sync_status,
              pc.sap_doc_number,
              COALESCE(pc.created_at, pc.capture_time) AS sort_created_at
       FROM prescription_captures pc
       JOIN mpo_users u ON pc.mpo_id = u.mpo_id
       JOIN doctors d ON pc.doctor_id = d.doctor_id
       LEFT JOIN territories t ON d.territory_id = t.territory_id
       WHERE pc.visit_id IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM visit_logs vl2
           WHERE vl2.mpo_id = pc.mpo_id
             AND vl2.doctor_id = pc.doctor_id
             AND TRUNC(vl2.visit_date) = TRUNC(CAST(pc.capture_time AS DATE))
         )
         AND ${rxConditions.join(' AND ')}
       ORDER BY COALESCE(pc.created_at, pc.capture_time) DESC
       FETCH FIRST :fetch_limit ROWS ONLY`,
      standaloneBinds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    standaloneRxRows = standaloneRes.rows;
    for (const row of standaloneRxRows) {
      if (row.PRESCRIPTION_ID) {
        allPrescriptionIds.add(row.PRESCRIPTION_ID);
      }
    }
  }

  // Batch-load PRESCRIPTION_ITEMS for all attached & standalone prescriptions
  const itemsByPrescriptionId = new Map();
  if (allPrescriptionIds.size > 0) {
    const rxIds = Array.from(allPrescriptionIds);
    const itemBinds = {};
    const placeholders = buildInClause(rxIds, 'pid', itemBinds);

    const itemRes = await connection.execute(
      `SELECT pi.prescription_id,
              pi.product_id,
              COALESCE(pi.medicine_name, TRIM(pr.brand_name || ' ' || NVL(pr.strength_dosage, ''))) AS medicine_name,
              pi.quantity
       FROM prescription_items pi
       LEFT JOIN products pr ON pi.product_id = pr.product_id
       WHERE pi.prescription_id IN (${placeholders.join(', ')})
       ORDER BY pi.rx_item_id ASC`,
      itemBinds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    for (const item of itemRes.rows) {
      const list = itemsByPrescriptionId.get(item.PRESCRIPTION_ID) || [];
      list.push({
        product_id: item.PRODUCT_ID,
        medicine_name: item.MEDICINE_NAME || null,
        quantity: Number(item.QUANTITY || 1),
      });
      itemsByPrescriptionId.set(item.PRESCRIPTION_ID, list);
    }
  }

  const visitEntries = result.rows.map((row) => {
    const doctorName = formatDoctorDisplayName(row.DOCTOR_TITLE, row.DOCTOR_FULL_NAME);
    const targetBrands = normalizeTargetBrands(row.TARGET_BRANDS_JSON);
    const promotionalItems = row.PROMOTIONAL_ITEMS_JSON
      ? normalizePromotionalItems(row.PROMOTIONAL_ITEMS_JSON)
      : legacyGiftsByVisit.get(row.VISIT_ID) || [];

    const prescriptions = (attachedRxByVisitId.get(row.VISIT_ID) || []).map((rx) => ({
      prescription_id: rx.PRESCRIPTION_ID,
      image_url: rx.IMAGE_URL || null,
      pharmacy_name: rx.PHARMACY_NAME || null,
      capture_time: rx.CAPTURE_TIME || null,
      items: itemsByPrescriptionId.get(rx.PRESCRIPTION_ID) || [],
    }));

    const firstRxImage = prescriptions.find((rx) => rx.image_url)?.image_url || null;

    return {
      entry_type: 'VISIT',
      visit_id: row.VISIT_ID,
      mpo_id: row.MPO_ID,
      mpo_username: row.MPO_USERNAME,
      mpo_name: row.MPO_NAME,
      doctor_id: row.DOCTOR_ID,
      doctor_name: doctorName,
      doctor_degree: row.DOCTOR_DEGREE,
      doctor_specialty: row.DOCTOR_SPECIALTY,
      doctor_class: row.DOCTOR_CLASS || null,
      doctor_designation: row.DOCTOR_DESIGNATION || null,
      doctor_phone: row.DOCTOR_PHONE || null,
      chamber_id: row.CHAMBER_ID ?? null,
      chamber_type: row.CHAMBER_TYPE || null,
      chamber_name: row.CHAMBER_NAME || null,
      chamber_address: row.CHAMBER_ADDRESS || null,
      chamber_category: row.CHAMBER_CATEGORY || null,
      territory_id: row.TERRITORY_ID ?? null,
      territory_name: row.TERRITORY_NAME || null,
      visit_date: row.VISIT_DATE,
      check_in_time: row.CHECK_IN_TIME,
      visit_shift: row.VISIT_SHIFT || null,
      gps_lat: row.CHECK_IN_LAT,
      gps_lng: row.CHECK_IN_LNG,
      gps_location_name: row.GPS_LOCATION_NAME || null,
      gps_accuracy: row.GPS_ACCURACY ?? null,
      gps_timestamp: row.GPS_TIMESTAMP || row.CHECK_IN_TIME || null,
      distance_meters: row.DISTANCE_METERS ?? null,
      remarks: row.REMARKS || null,
      gift_image_url: row.GIFT_IMAGE_URL || null,
      prescription_photo_url: row.PRESCRIPTION_PHOTO_URL || firstRxImage || null,
      target_brands: targetBrands,
      promotional_items: promotionalItems,
      prescriptions,
      sap_sync_status: row.SAP_SYNC_STATUS,
      sap_doc_number: row.SAP_DOC_NUMBER || null,
      created_at: row.CREATED_AT,
    };
  });

  const standaloneEntries = standaloneRxRows.map((row) => {
    const doctorName = formatDoctorDisplayName(row.DOCTOR_TITLE, row.DOCTOR_FULL_NAME);
    const rxObj = {
      prescription_id: row.PRESCRIPTION_ID,
      image_url: row.IMAGE_URL || null,
      pharmacy_name: row.PHARMACY_NAME || null,
      capture_time: row.CAPTURE_TIME || null,
      items: itemsByPrescriptionId.get(row.PRESCRIPTION_ID) || [],
    };

    return {
      entry_type: 'RX_ONLY',
      visit_id: `rx-${row.PRESCRIPTION_ID}`,
      prescription_id: row.PRESCRIPTION_ID,
      mpo_id: row.MPO_ID,
      mpo_username: row.MPO_USERNAME,
      mpo_name: row.MPO_NAME,
      doctor_id: row.DOCTOR_ID,
      doctor_name: doctorName,
      doctor_degree: row.DOCTOR_DEGREE,
      doctor_specialty: row.DOCTOR_SPECIALTY,
      doctor_class: row.DOCTOR_CLASS || null,
      doctor_designation: row.DOCTOR_DESIGNATION || null,
      doctor_phone: row.DOCTOR_PHONE || null,
      chamber_id: null,
      chamber_type: null,
      chamber_name: row.CHAMBER_NAME || null,
      chamber_address: row.CHAMBER_ADDRESS || null,
      chamber_category: null,
      territory_id: row.TERRITORY_ID ?? null,
      territory_name: row.TERRITORY_NAME || null,
      visit_date: row.VISIT_DATE,
      check_in_time: row.CAPTURE_TIME,
      visit_shift: null,
      gps_lat: row.CAPTURE_LAT ?? null,
      gps_lng: row.CAPTURE_LNG ?? null,
      gps_location_name: row.PHARMACY_NAME || null,
      gps_accuracy: null,
      gps_timestamp: row.CAPTURE_TIME || null,
      distance_meters: null,
      remarks: row.PHARMACY_NAME ? `Standalone Rx (${row.PHARMACY_NAME})` : 'Standalone Rx Capture',
      gift_image_url: null,
      prescription_photo_url: row.IMAGE_URL || null,
      target_brands: [],
      promotional_items: [],
      prescriptions: [rxObj],
      sap_sync_status: row.SAP_SYNC_STATUS,
      sap_doc_number: row.SAP_DOC_NUMBER || null,
      created_at: row.SORT_CREATED_AT,
    };
  });

  await hydratePromoItemNames(
    connection,
    visitEntries.map((v) => v.promotional_items)
  );

  return [...visitEntries, ...standaloneEntries]
    .sort((a, b) => new Date(b.created_at || b.check_in_time || 0) - new Date(a.created_at || a.check_in_time || 0))
    .slice(0, limit);
}

export const prescriptionPhotoUpload = upload.single('prescription_photo');

export async function handleCreateVisit(req, res) {
  let connection;
  try {
    const uploadedPrescriptionUrl = await resolvePhotoUrl(
      req.file,
      req.body?.prescription_photo_url,
      'prescription'
    );

    connection = await getConnection();
    const result = await insertSingleVisit(connection, req.user, req.body || {}, {
      sourcePlatform: detectSourcePlatform(req, 'APP'),
      uploadedPrescriptionUrl,
    });

    res.status(result.deduplicated ? 200 : 201).json({
      success: true,
      message: result.deduplicated
        ? 'Doctor call already recorded'
        : 'Doctor call logged successfully',
      ...result,
    });
  } catch (error) {
    await safeRollback(connection);
    const isClientError =
      /required|invalid|limit|not found|unapproved|not approved|exceeds/i.test(
        error.message || ''
      );
    res.status(isClientError ? 400 : 500).json({
      success: false,
      message: error.message || 'Failed to record doctor call',
    });
  } finally {
    await closeConnection(connection);
  }
}

export async function handleListVisits(req, res) {
  let connection;
  try {
    connection = await getConnection();
    const visits = await queryVisitsList(connection, req.user, req.query || {});
    res.json({
      success: true,
      total: visits.length,
      visits,
      calls: visits,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to load doctor calls',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
}

export { safeRollback };
