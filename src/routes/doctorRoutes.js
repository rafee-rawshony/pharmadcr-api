import express from 'express';
import oracledb from 'oracledb';
import { getConnection, closeConnection, safeRollback } from '../config/db.js';
import { authenticateToken, authorizeRoles } from '../middleware/authMiddleware.js';
import { AUDIT_ACTIONS, detectSourcePlatform, logActivity } from '../utils/auditLogger.js';
import {
  VALID_CHAMBER_TYPES,
  VALID_GENDERS,
  VALID_RELIGIONS,
  VALID_WORK_LOCATIONS,
  computeChamberCategory,
  formatDoctorName,
  isNonEmptyString,
  normalizeAndValidateBmdc,
  normalizeEnumOption,
  normalizeTargetBrands,
  normalizeVisitingDays,
  normalizeVisitingShift,
  parseCoordinate,
  parseStringArray,
  resolveDoctorQualification,
  toNullableNumber,
  validateGpsAccuracy,
  validatePhoneNumber,
} from '../utils/doctorHelpers.js';
import { resolvePhotoUrl, upload } from '../utils/uploadHelper.js';

const router = express.Router();

export const doctorPhotoUpload = upload.fields([
  { name: 'nameplate_photo', maxCount: 1 },
  { name: 'visiting_card_photo', maxCount: 1 },
]);

function formatDoctorCategory(doctorType, doctorClass = null) {
  if (doctorClass) return String(doctorClass).trim().toUpperCase();
  if (!doctorType) return null;
  const upper = String(doctorType).trim().toUpperCase();
  if (upper.startsWith('CATEGORY_')) {
    return upper.replace('CATEGORY_', '');
  }
  return upper;
}

function buildDisplayName(title, fullName) {
  const rawName = String(fullName || '').trim();
  const rawTitle = String(title || '').trim();
  if (rawTitle && !rawName.toLowerCase().startsWith(rawTitle.toLowerCase())) {
    return `${rawTitle} ${rawName}`.trim();
  }
  return rawName;
}

function mapChamberRow(row) {
  const targetBrands = normalizeTargetBrands(row.TARGET_BRANDS_JSON);
  return {
    chamber_id: row.CHAMBER_ID,
    doctor_id: row.DOCTOR_ID,
    chamber_type: row.CHAMBER_TYPE || 'Base/Regular',
    chamber_name: row.CHAMBER_NAME || null,
    chamber_address: row.CHAMBER_ADDRESS,
    chamber_phone: row.CHAMBER_PHONE || null,
    work_location: row.WORK_LOCATION || null,
    territory_id: row.TERRITORY_ID ?? null,
    territory_name: row.TERRITORY_NAME || null,
    visiting_shift: row.VISITING_SHIFT || null,
    visiting_days: row.VISITING_DAYS || null,
    visiting_days_hours: row.VISITING_DAYS_HOURS || null,
    patients_per_day: row.PATIENTS_PER_DAY ?? null,
    chamber_category: row.CHAMBER_CATEGORY || null,
    target_brands: targetBrands,
    chamber_lat: row.CHAMBER_LAT ?? null,
    chamber_lng: row.CHAMBER_LNG ?? null,
    gps_location_name: row.GPS_LOCATION_NAME || null,
    gps_accuracy: row.GPS_ACCURACY ?? null,
    gps_timestamp: row.GPS_TIMESTAMP || null,
    nameplate_photo_url: row.NAMEPLATE_PHOTO_URL || null,
    visiting_card_photo_url: row.VISITING_CARD_PHOTO_URL || null,
    status: row.STATUS,
    rejection_comment: row.REJECTION_COMMENT || null,
    created_at: row.CREATED_AT || null,
  };
}

// Parse & validate chamber inputs and insert a PENDING row into doctor_chambers
async function createChamberRecord(connection, req, doctorId, fallbackTerritoryId, defaultChamberType = 'Base/Regular') {
  const body = req.body || {};

  const chamberAddress = isNonEmptyString(body.chamber_address) ? body.chamber_address.trim() : null;
  if (!chamberAddress) {
    throw new Error('chamber_address is required');
  }

  const chamberType = normalizeEnumOption(
    body.chamber_type,
    VALID_CHAMBER_TYPES,
    'chamber_type',
    defaultChamberType
  );
  const workLocation = normalizeEnumOption(
    body.work_location,
    VALID_WORK_LOCATIONS,
    'work_location',
    'Head Quarter'
  );

  const territoryId = toNullableNumber(body.territory_id) ?? fallbackTerritoryId ?? 1;
  const terrCheck = await connection.execute(
    `SELECT territory_id FROM territories WHERE territory_id = :territory_id`,
    { territory_id: territoryId }
  );
  if (terrCheck.rows.length === 0) {
    throw new Error(`Territory ID ${territoryId} not found`);
  }

  const visitingShift = normalizeVisitingShift(body.visiting_shift ?? body.shift, true);
  const visitingDays = normalizeVisitingDays(body.visiting_days);
  const visitingDaysHours = isNonEmptyString(body.visiting_days_hours)
    ? body.visiting_days_hours.trim()
    : [visitingDays, visitingShift].filter(Boolean).join(' · ') || null;

  const patientsPerDay = toNullableNumber(body.patients_per_day);
  if (patientsPerDay === null || patientsPerDay < 0) {
    throw new Error('Valid patients_per_day (>= 0) is required');
  }
  const chamberCategory = computeChamberCategory(patientsPerDay);

  const chamberPhone = validatePhoneNumber(body.chamber_phone, false);
  const targetBrands = normalizeTargetBrands(body.target_brands ?? body.target_brands_json);
  const targetBrandsJson = targetBrands.length > 0 ? JSON.stringify(targetBrands) : null;

  const lat = parseCoordinate(body.chamber_lat ?? body.gps_lat ?? body.latitude, -90, 90);
  const lng = parseCoordinate(body.chamber_lng ?? body.gps_lng ?? body.longitude, -180, 180);
  if (lat === null || lng === null) {
    throw new Error('Valid GPS coordinates (chamber_lat/gps_lat and chamber_lng/gps_lng) are required');
  }

  const gpsAccuracy = validateGpsAccuracy(body.gps_accuracy);
  const gpsLocationName = isNonEmptyString(body.gps_location_name)
    ? body.gps_location_name.trim().slice(0, 290)
    : null;
  const gpsTimestamp = isNonEmptyString(body.gps_timestamp)
    ? body.gps_timestamp.trim().slice(0, 55)
    : new Date().toISOString();

  const nameplateFile = req.files?.nameplate_photo?.[0] || null;
  const visitingCardFile = req.files?.visiting_card_photo?.[0] || null;

  const nameplatePhotoUrl = await resolvePhotoUrl(
    nameplateFile,
    body.nameplate_photo_url ?? body.nameplate_image_url,
    'nameplate'
  );
  if (!nameplatePhotoUrl) {
    throw new Error('Nameplate photo (nameplate_photo or nameplate_photo_url) is mandatory');
  }

  const visitingCardPhotoUrl = await resolvePhotoUrl(
    visitingCardFile,
    body.visiting_card_photo_url,
    'visiting_card'
  );

  const chamberName = isNonEmptyString(body.chamber_name ?? body.hospital_name)
    ? String(body.chamber_name ?? body.hospital_name).trim()
    : null;

  const insertChamber = await connection.execute(
    `INSERT INTO doctor_chambers (
       doctor_id, chamber_type, chamber_name, chamber_address, chamber_phone,
       work_location, territory_id, visiting_shift, visiting_days, visiting_days_hours,
       patients_per_day, chamber_category, target_brands_json,
       chamber_lat, chamber_lng, gps_location_name, gps_accuracy, gps_timestamp,
       nameplate_photo_url, visiting_card_photo_url, status, created_by_mpo_id
     ) VALUES (
       :doctor_id, :chamber_type, :chamber_name, :chamber_address, :chamber_phone,
       :work_location, :territory_id, :visiting_shift, :visiting_days, :visiting_days_hours,
       :patients_per_day, :chamber_category, :target_brands_json,
       :chamber_lat, :chamber_lng, :gps_location_name, :gps_accuracy, :gps_timestamp,
       :nameplate_photo_url, :visiting_card_photo_url, 'PENDING', :created_by_mpo_id
     ) RETURNING chamber_id INTO :out_chamber_id`,
    {
      doctor_id: doctorId,
      chamber_type: chamberType,
      chamber_name: chamberName,
      chamber_address: chamberAddress,
      chamber_phone: chamberPhone,
      work_location: workLocation,
      territory_id: territoryId,
      visiting_shift: visitingShift,
      visiting_days: visitingDays,
      visiting_days_hours: visitingDaysHours,
      patients_per_day: Math.round(patientsPerDay),
      chamber_category: chamberCategory,
      target_brands_json: targetBrandsJson,
      chamber_lat: lat,
      chamber_lng: lng,
      gps_location_name: gpsLocationName,
      gps_accuracy: gpsAccuracy,
      gps_timestamp: gpsTimestamp,
      nameplate_photo_url: nameplatePhotoUrl,
      visiting_card_photo_url: visitingCardPhotoUrl,
      created_by_mpo_id: req.user.mpo_id,
      out_chamber_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
    },
    { autoCommit: false }
  );

  return {
    chamber_id: insertChamber.outBinds.out_chamber_id[0],
    chamber_type: chamberType,
    chamber_name: chamberName,
    chamber_address: chamberAddress,
    chamber_category: chamberCategory,
    territory_id: territoryId,
    visiting_days_hours: visitingDaysHours,
    chamber_lat: lat,
    chamber_lng: lng,
    nameplate_photo_url: nameplatePhotoUrl,
    visiting_card_photo_url: visitingCardPhotoUrl,
  };
}

// ============================================================================
// Shared Handler: Create New Doctor + First Chamber OR Add Chamber to Existing Doctor
// Mounted on POST /api/v1/doctors, POST /api/v1/doctors/:doctorId/chambers,
// and POST /api/v1/mpo/doctors
// ============================================================================
export async function handleCreateDoctorOrChamber(req, res) {
  const { mpo_id, role, territory_id } = req.user;
  const body = req.body || {};
  const existingDoctorId = toNullableNumber(req.params?.doctorId ?? body.existing_doctor_id);

  let connection;
  try {
    connection = await getConnection();

    // Mode 1: Add a new PENDING chamber to an existing doctor without altering doctor fields
    if (existingDoctorId !== null) {
      if (!Number.isInteger(existingDoctorId) || existingDoctorId <= 0) {
        return res.status(400).json({ success: false, message: 'Invalid existing_doctor_id' });
      }

      const docRes = await connection.execute(
        `SELECT doctor_id, title, full_name, territory_id FROM doctors WHERE doctor_id = :doctor_id`,
        { doctor_id: existingDoctorId }
      );
      if (docRes.rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Existing doctor not found' });
      }

      const existingDoc = docRes.rows[0];
      const chamber = await createChamberRecord(
        connection,
        req,
        existingDoctorId,
        territory_id ?? existingDoc.TERRITORY_ID,
        'Multiple/Additional'
      );

      const doctorName = buildDisplayName(existingDoc.TITLE, existingDoc.FULL_NAME);

      await logActivity({
        conn: connection,
        actorId: mpo_id,
        actorRole: role,
        sourcePlatform: detectSourcePlatform(req, 'APP'),
        actionType: AUDIT_ACTIONS.NEW_CHAMBER_REQUEST,
        entityType: 'CHAMBER',
        entityId: chamber.chamber_id,
        territoryId: chamber.territory_id,
        description: `Proposed new ${chamber.chamber_type} chamber for ${doctorName}`,
      });

      await connection.commit();

      return res.status(201).json({
        success: true,
        mode: 'CHAMBER_ADDED',
        message: 'New chamber submitted for approval',
        doctor_id: existingDoctorId,
        chamber_id: chamber.chamber_id,
        chamber_category: chamber.chamber_category,
        status: 'PENDING',
      });
    }

    // Mode 2: Create a brand-new Doctor + initial PENDING chamber
    const formattedFullName = formatDoctorName(body.full_name ?? body.doctor_name);
    const phoneNumber = validatePhoneNumber(body.phone_number ?? body.mobile, true);
    const qual = resolveDoctorQualification({
      is_qualified: body.is_qualified,
      degree: body.degree,
      specialize_degrees: body.specialize_degrees,
      specialty: body.specialty,
      designation: body.designation,
    });
    const bmdcCode = normalizeAndValidateBmdc(
      body.bmdc_code ?? body.bmdc_reg_no,
      qual.is_qualified === 1
    );

    const gender = normalizeEnumOption(body.gender, VALID_GENDERS, 'gender', null);
    const religion = normalizeEnumOption(body.religion, VALID_RELIGIONS, 'religion', null);
    const dobDayMonth = isNonEmptyString(body.dob_day_month) ? body.dob_day_month.trim() : null;
    const marriageDayMonth = isNonEmptyString(body.marriage_day_month)
      ? body.marriage_day_month.trim()
      : null;
    const morningInstitute = isNonEmptyString(body.morning_institute)
      ? body.morning_institute.trim()
      : 'N/A';

    // Duplicate check: phone_number
    const dupPhone = await connection.execute(
      `SELECT doctor_id, full_name FROM doctors WHERE phone_number = :phone OR mobile = :phone`,
      { phone: phoneNumber }
    );
    if (dupPhone.rows.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'A doctor with this phone_number already exists',
        existing_doctor_id: dupPhone.rows[0].DOCTOR_ID,
      });
    }

    // Duplicate check: bmdc_code (when present)
    if (bmdcCode) {
      const dupBmdc = await connection.execute(
        `SELECT doctor_id, full_name
         FROM doctors
         WHERE bmdc_reg_no IS NOT NULL
           AND UPPER(REPLACE(bmdc_reg_no, ' ', '')) = :bmdc`,
        { bmdc: bmdcCode }
      );
      if (dupBmdc.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: 'A doctor with this BMDC code already exists',
          existing_doctor_id: dupBmdc.rows[0].DOCTOR_ID,
        });
      }
    }

    // Pre-validate & upload chamber fields + photos BEFORE inserting doctor row
    const chamberAddr = isNonEmptyString(body.chamber_address) ? body.chamber_address.trim() : null;
    if (!chamberAddr) {
      return res.status(400).json({ success: false, message: 'chamber_address is required' });
    }

    const previewLat = parseCoordinate(body.chamber_lat ?? body.gps_lat ?? body.latitude, -90, 90);
    const previewLng = parseCoordinate(body.chamber_lng ?? body.gps_lng ?? body.longitude, -180, 180);
    if (previewLat === null || previewLng === null) {
      return res.status(400).json({
        success: false,
        message: 'Valid GPS coordinates (chamber_lat/gps_lat and chamber_lng/gps_lng) are required',
      });
    }
    validateGpsAccuracy(body.gps_accuracy);

    const chamberTerritoryId = toNullableNumber(body.territory_id) ?? territory_id ?? 1;

    // Insert doctor first in the transaction, then chamber record (rolling back both on any failure)
    const docInsert = await connection.execute(
      `INSERT INTO doctors (
         bmdc_reg_no, title, full_name, degree, specialty, doctor_type,
         phone_number, mobile, dob_day_month, marriage_day_month,
         gender, religion, morning_institute, is_qualified,
         specialize_degrees, designation, doctor_class,
         assistant_name, assistant_mobile, hospital_name,
         chamber_address, chamber_lat, chamber_lng, visiting_days_hours,
         nameplate_image_url, territory_id, approval_status, created_by_mpo_id
       ) VALUES (
         :bmdc_reg_no, :title, :full_name, :degree, :specialty, :doctor_type,
         :phone_number, :mobile, :dob_day_month, :marriage_day_month,
         :gender, :religion, :morning_institute, :is_qualified,
         :specialize_degrees, :designation, :doctor_class,
         :assistant_name, :assistant_mobile, :hospital_name,
         :chamber_address, :chamber_lat, :chamber_lng, :visiting_days_hours,
         :nameplate_image_url, :territory_id, 'PENDING', :created_by_mpo_id
       ) RETURNING doctor_id INTO :out_doctor_id`,
      {
        bmdc_reg_no: bmdcCode,
        title: 'DR.',
        full_name: formattedFullName,
        degree: qual.degree,
        specialty: qual.specialty,
        doctor_type: qual.doctor_type,
        phone_number: phoneNumber,
        mobile: phoneNumber,
        dob_day_month: dobDayMonth,
        marriage_day_month: marriageDayMonth,
        gender,
        religion,
        morning_institute: morningInstitute,
        is_qualified: qual.is_qualified,
        specialize_degrees:
          qual.specialize_degrees.length > 0 ? JSON.stringify(qual.specialize_degrees) : null,
        designation: qual.designation,
        doctor_class: qual.doctor_class,
        assistant_name: isNonEmptyString(body.assistant_name) ? body.assistant_name.trim() : null,
        assistant_mobile: isNonEmptyString(body.assistant_mobile)
          ? body.assistant_mobile.trim()
          : null,
        hospital_name: isNonEmptyString(body.chamber_name ?? body.hospital_name)
          ? String(body.chamber_name ?? body.hospital_name).trim()
          : null,
        chamber_address: chamberAddr,
        chamber_lat: previewLat,
        chamber_lng: previewLng,
        visiting_days_hours: isNonEmptyString(body.visiting_days_hours)
          ? body.visiting_days_hours.trim()
          : null,
        nameplate_image_url: isNonEmptyString(body.nameplate_photo_url ?? body.nameplate_image_url)
          ? String(body.nameplate_photo_url ?? body.nameplate_image_url).trim()
          : null,
        territory_id: chamberTerritoryId,
        created_by_mpo_id: mpo_id,
        out_doctor_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      },
      { autoCommit: false }
    );

    const newDoctorId = docInsert.outBinds.out_doctor_id[0];

    const chamber = await createChamberRecord(
      connection,
      req,
      newDoctorId,
      chamberTerritoryId,
      'Base/Regular'
    );

    // Sync nameplate_image_url & visiting_days_hours back to doctors row for full legacy compatibility
    await connection.execute(
      `UPDATE doctors
       SET nameplate_image_url = :nameplate_url,
           visiting_days_hours = COALESCE(visiting_days_hours, :vdh)
       WHERE doctor_id = :doctor_id`,
      {
        nameplate_url: chamber.nameplate_photo_url,
        vdh: chamber.visiting_days_hours,
        doctor_id: newDoctorId,
      },
      { autoCommit: false }
    );

    if (body.task_id) {
      await connection.execute(
        `UPDATE doctor_discovery_tasks
         SET status = 'COMPLETED',
             created_doctor_id = :doctor_id,
             completed_at = SYSTIMESTAMP
         WHERE task_id = :task_id
           AND mpo_id = :mpo_id`,
        {
          doctor_id: newDoctorId,
          task_id: Number(body.task_id),
          mpo_id,
        },
        { autoCommit: false }
      );
    }

    await logActivity({
      conn: connection,
      actorId: mpo_id,
      actorRole: role,
      sourcePlatform: detectSourcePlatform(req, 'APP'),
      actionType: AUDIT_ACTIONS.NEW_DOCTOR_REQUEST,
      entityType: 'DOCTOR',
      entityId: newDoctorId,
      territoryId: chamber.territory_id,
      description: `Submitted Doctor Enlistment request for ${formattedFullName}`,
    });

    await connection.commit();

    return res.status(201).json({
      success: true,
      mode: 'DOCTOR_CREATED',
      message: 'New doctor request submitted for approval',
      doctor_id: newDoctorId,
      chamber_id: chamber.chamber_id,
      full_name: formattedFullName,
      doctor_class: qual.doctor_class,
      chamber_category: chamber.chamber_category,
      approval_status: 'PENDING',
    });
  } catch (error) {
    await safeRollback(connection);
    const isClientError =
      /required|invalid|mandatory|limit|cannot|exceeds|not found/i.test(error.message || '');
    return res.status(isClientError ? 400 : 500).json({
      success: false,
      message: error.message || 'Failed to submit doctor or chamber request',
    });
  } finally {
    await closeConnection(connection);
  }
}

// ============================================================================
// 0. GET /api/v1/doctors/search?q=&phone=&bmdc=&approved_only=
//    Duplicate Check & Doctor Search (OR across q/phone/bmdc, space/dot-insensitive)
// ============================================================================
router.get('/search', authenticateToken, async (req, res) => {
  const { q, phone, bmdc, approved_only } = req.query;
  const approvedOnly = approved_only === 'true' || approved_only === '1';

  let connection;
  try {
    connection = await getConnection();

    const orConditions = [];
    const binds = {};

    if (isNonEmptyString(q)) {
      const strippedDr = q.trim().toUpperCase().replace(/^(DR\.?\s*)+/i, '');
      const normQ = (strippedDr || q.trim().toUpperCase()).replace(/[\s.]+/g, '');
      const digitsQ = q.replace(/\D/g, '');
      const bmdcQ = q.trim().replace(/[\s-]+/g, '').toUpperCase();

      const qSubclauses = [];
      if (normQ) {
        qSubclauses.push(
          `REPLACE(REPLACE(UPPER(NVL(d.full_name, '')), ' ', ''), '.', '') LIKE '%' || :normQ || '%'`,
          `REPLACE(REPLACE(UPPER(NVL(d.title, '') || NVL(d.full_name, '')), ' ', ''), '.', '') LIKE '%' || :normQ || '%'`
        );
        binds.normQ = normQ;
      }
      if (digitsQ) {
        qSubclauses.push(
          `REGEXP_REPLACE(NVL(COALESCE(d.phone_number, d.mobile), ''), '[^0-9]', '') LIKE '%' || :digitsQ || '%'`
        );
        binds.digitsQ = digitsQ;
      }
      if (bmdcQ) {
        qSubclauses.push(
          `UPPER(REPLACE(REPLACE(NVL(d.bmdc_reg_no, ''), ' ', ''), '-', '')) LIKE '%' || :bmdcQ || '%'`
        );
        binds.bmdcQ = bmdcQ;
      }

      if (qSubclauses.length > 0) {
        orConditions.push(`(${qSubclauses.join(' OR ')})`);
      }
    }

    if (isNonEmptyString(phone)) {
      const normPhone = phone.replace(/\D/g, '');
      if (normPhone) {
        orConditions.push(
          `REGEXP_REPLACE(NVL(COALESCE(d.phone_number, d.mobile), ''), '[^0-9]', '') LIKE '%' || :norm_phone || '%'`
        );
        binds.norm_phone = normPhone;
      }
    }

    if (isNonEmptyString(bmdc)) {
      const normBmdc = bmdc.replace(/[\s-]+/g, '').toUpperCase();
      if (normBmdc) {
        orConditions.push(
          `UPPER(REPLACE(REPLACE(NVL(d.bmdc_reg_no, ''), ' ', ''), '-', '')) LIKE '%' || :norm_bmdc || '%'`
        );
        binds.norm_bmdc = normBmdc;
      }
    }

    const whereParts = [];
    if (approvedOnly) {
      whereParts.push(`UPPER(d.approval_status) IN ('ACTIVE', 'APPROVED')`);
    }
    if (orConditions.length > 0) {
      whereParts.push(`(${orConditions.join(' OR ')})`);
    }
    const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';

    const docsRes = await connection.execute(
      `SELECT d.doctor_id,
              d.title,
              d.full_name,
              d.bmdc_reg_no,
              COALESCE(d.phone_number, d.mobile) AS phone_number,
              d.dob_day_month,
              d.marriage_day_month,
              d.gender,
              d.religion,
              d.morning_institute,
              NVL(d.is_qualified, 1) AS is_qualified,
              d.degree,
              d.specialize_degrees,
              d.specialty,
              d.designation,
              d.doctor_class,
              d.doctor_type,
              d.territory_id,
              t.territory_name,
              d.approval_status
       FROM doctors d
       LEFT JOIN territories t ON d.territory_id = t.territory_id
       ${whereClause}
       ORDER BY d.full_name ASC
       FETCH FIRST 50 ROWS ONLY`,
      binds
    );

    const doctorIds = docsRes.rows.map((r) => r.DOCTOR_ID);
    const chambersByDoctorId = new Map();

    if (doctorIds.length > 0) {
      const chBinds = {};
      const placeholders = doctorIds.map((id, idx) => {
        const key = `did${idx}`;
        chBinds[key] = id;
        return `:${key}`;
      });
      const statusFilter = approvedOnly ? `AND UPPER(dc.status) = 'APPROVED'` : '';

      const chRes = await connection.execute(
        `SELECT dc.*, t.territory_name
         FROM doctor_chambers dc
         LEFT JOIN territories t ON dc.territory_id = t.territory_id
         WHERE dc.doctor_id IN (${placeholders.join(', ')})
           ${statusFilter}
         ORDER BY dc.chamber_id ASC`,
        chBinds
      );

      for (const chRow of chRes.rows) {
        const list = chambersByDoctorId.get(chRow.DOCTOR_ID) || [];
        list.push(mapChamberRow(chRow));
        chambersByDoctorId.set(chRow.DOCTOR_ID, list);
      }
    }

    const doctors = docsRes.rows.map((row) => ({
      doctor_id: row.DOCTOR_ID,
      full_name: buildDisplayName(row.TITLE, row.FULL_NAME),
      bmdc_code: row.BMDC_REG_NO || null,
      bmdc_reg_no: row.BMDC_REG_NO || null,
      phone_number: row.PHONE_NUMBER || null,
      dob_day_month: row.DOB_DAY_MONTH || null,
      marriage_day_month: row.MARRIAGE_DAY_MONTH || null,
      gender: row.GENDER || null,
      religion: row.RELIGION || null,
      morning_institute: row.MORNING_INSTITUTE || null,
      is_qualified: Number(row.IS_QUALIFIED ?? 1),
      degree: row.DEGREE,
      specialize_degrees: parseStringArray(row.SPECIALIZE_DEGREES),
      specialty: row.SPECIALTY,
      designation: row.DESIGNATION || null,
      doctor_class: row.DOCTOR_CLASS || formatDoctorCategory(row.DOCTOR_TYPE),
      category: formatDoctorCategory(row.DOCTOR_TYPE, row.DOCTOR_CLASS),
      territory_id: row.TERRITORY_ID,
      territory_name: row.TERRITORY_NAME || null,
      status: row.APPROVAL_STATUS,
      approval_status: row.APPROVAL_STATUS,
      chambers: chambersByDoctorId.get(row.DOCTOR_ID) || [],
    }));

    res.json({
      success: true,
      total: doctors.length,
      doctors,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to search doctors',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

// ============================================================================
// 0B. POST /api/v1/doctors & POST /api/v1/doctors/:doctorId/chambers
// ============================================================================
router.post('/', authenticateToken, doctorPhotoUpload, handleCreateDoctorOrChamber);
router.post('/:doctorId/chambers', authenticateToken, doctorPhotoUpload, handleCreateDoctorOrChamber);

// ============================================================================
// Shared Helpers: Fetch Pending Doctors & Pending Chambers for Web Approval
// Used by GET /api/v1/doctors/pending, /chambers/pending & /manager/dashboard
// ============================================================================
export async function fetchPendingDoctors(connection, requester) {
  const isAdmin = requester.role === 'ADMIN';
  const scopeFilter = isAdmin
    ? ''
    : 'AND (u.manager_id = :manager_id OR d.territory_id = :territory_id)';
  const binds = isAdmin
    ? {}
    : {
        manager_id: requester.mpo_id,
        territory_id: requester.territory_id ?? null,
      };

  const result = await connection.execute(
    `SELECT d.doctor_id,
            d.title,
            d.full_name,
            d.bmdc_reg_no,
            COALESCE(d.phone_number, d.mobile) AS phone_number,
            d.dob_day_month,
            d.marriage_day_month,
            d.gender,
            d.religion,
            d.morning_institute,
            NVL(d.is_qualified, 1) AS is_qualified,
            d.degree,
            d.specialize_degrees,
            d.specialty,
            d.designation,
            d.doctor_class,
            d.doctor_type,
            d.chamber_address,
            d.chamber_lat,
            d.chamber_lng,
            d.nameplate_image_url,
            d.approval_status,
            TO_CHAR(d.created_at, 'YYYY-MM-DD') AS created_at,
            u.full_name AS submitted_by_name,
            t.territory_name,
            dc.chamber_id,
            dc.chamber_type,
            dc.chamber_name,
            dc.chamber_phone,
            dc.work_location,
            dc.visiting_shift,
            dc.visiting_days,
            dc.patients_per_day,
            dc.chamber_category,
            dc.target_brands_json,
            dc.gps_location_name,
            dc.gps_accuracy,
            dc.gps_timestamp,
            dc.nameplate_photo_url,
            dc.visiting_card_photo_url
     FROM doctors d
     LEFT JOIN mpo_users u ON d.created_by_mpo_id = u.mpo_id
     LEFT JOIN territories t ON d.territory_id = t.territory_id
     OUTER APPLY (
       SELECT *
       FROM doctor_chambers dc2
       WHERE dc2.doctor_id = d.doctor_id
       ORDER BY dc2.chamber_id ASC
       FETCH FIRST 1 ROW ONLY
     ) dc
     WHERE d.approval_status = 'PENDING'
       ${scopeFilter}
     ORDER BY d.created_at DESC`,
    binds
  );

  return result.rows.map((row) => {
    const nameplateUrl = row.NAMEPLATE_PHOTO_URL || row.NAMEPLATE_IMAGE_URL || null;
    return {
      doctor_id: row.DOCTOR_ID,
      chamber_id: row.CHAMBER_ID ?? null,
      full_name: buildDisplayName(row.TITLE, row.FULL_NAME),
      bmdc_reg_no: row.BMDC_REG_NO || null,
      bmdc_code: row.BMDC_REG_NO || null,
      phone_number: row.PHONE_NUMBER || null,
      dob_day_month: row.DOB_DAY_MONTH || null,
      marriage_day_month: row.MARRIAGE_DAY_MONTH || null,
      gender: row.GENDER || null,
      religion: row.RELIGION || null,
      morning_institute: row.MORNING_INSTITUTE || null,
      is_qualified: Number(row.IS_QUALIFIED ?? 1),
      degree: row.DEGREE,
      specialize_degrees: parseStringArray(row.SPECIALIZE_DEGREES),
      specialty: row.SPECIALTY,
      designation: row.DESIGNATION || null,
      doctor_class: row.DOCTOR_CLASS || formatDoctorCategory(row.DOCTOR_TYPE),
      category: formatDoctorCategory(row.DOCTOR_TYPE, row.DOCTOR_CLASS),
      chamber_type: row.CHAMBER_TYPE || 'Base/Regular',
      chamber_name: row.CHAMBER_NAME || null,
      chamber_address: row.CHAMBER_ADDRESS,
      chamber_phone: row.CHAMBER_PHONE || null,
      work_location: row.WORK_LOCATION || null,
      visiting_shift: row.VISITING_SHIFT || null,
      visiting_days: row.VISITING_DAYS || null,
      patients_per_day: row.PATIENTS_PER_DAY ?? null,
      chamber_category: row.CHAMBER_CATEGORY || null,
      target_brands: normalizeTargetBrands(row.TARGET_BRANDS_JSON),
      chamber_lat: row.CHAMBER_LAT,
      chamber_lng: row.CHAMBER_LNG,
      gps_location_name: row.GPS_LOCATION_NAME || null,
      gps_accuracy: row.GPS_ACCURACY ?? null,
      gps_timestamp: row.GPS_TIMESTAMP || null,
      nameplate_image_url: nameplateUrl,
      nameplate_photo_url: nameplateUrl,
      visiting_card_photo_url: row.VISITING_CARD_PHOTO_URL || null,
      submitted_by_name: row.SUBMITTED_BY_NAME || null,
      territory_name: row.TERRITORY_NAME || null,
      status: row.APPROVAL_STATUS,
      created_at: row.CREATED_AT,
    };
  });
}

export async function fetchPendingChambers(connection, requester) {
  const isAdmin = requester.role === 'ADMIN';
  const scopeFilter = isAdmin
    ? ''
    : 'AND (u.manager_id = :manager_id OR dc.territory_id = :territory_id)';
  const binds = isAdmin
    ? {}
    : {
        manager_id: requester.mpo_id,
        territory_id: requester.territory_id ?? null,
      };

  const result = await connection.execute(
    `SELECT dc.*,
            t.territory_name,
            u.full_name AS submitted_by_name,
            d.title,
            d.full_name AS doctor_full_name,
            d.bmdc_reg_no,
            COALESCE(d.phone_number, d.mobile) AS phone_number,
            d.degree,
            d.specialty,
            d.designation,
            d.doctor_class,
            d.approval_status AS doctor_approval_status,
            TO_CHAR(dc.created_at, 'YYYY-MM-DD') AS created_date
     FROM doctor_chambers dc
     JOIN doctors d ON dc.doctor_id = d.doctor_id
     LEFT JOIN territories t ON dc.territory_id = t.territory_id
     LEFT JOIN mpo_users u ON COALESCE(dc.created_by_mpo_id, d.created_by_mpo_id) = u.mpo_id
     WHERE UPPER(dc.status) = 'PENDING'
       ${scopeFilter}
     ORDER BY dc.created_at DESC`,
    binds
  );

  return result.rows.map((row) => ({
    ...mapChamberRow(row),
    created_at: row.CREATED_DATE,
    submitted_by_name: row.SUBMITTED_BY_NAME || null,
    doctor_name: buildDisplayName(row.TITLE, row.DOCTOR_FULL_NAME),
    bmdc_code: row.BMDC_REG_NO || null,
    phone_number: row.PHONE_NUMBER || null,
    degree: row.DEGREE,
    specialty: row.SPECIALTY,
    designation: row.DESIGNATION || null,
    doctor_class: row.DOCTOR_CLASS || null,
    doctor_approval_status: row.DOCTOR_APPROVAL_STATUS,
  }));
}

// ============================================================================
// 1. GET /api/v1/doctors/pending & /api/v1/doctors/chambers/pending
// ============================================================================
router.get(
  '/pending',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    let connection;
    try {
      connection = await getConnection();
      const [doctors, chambers] = await Promise.all([
        fetchPendingDoctors(connection, req.user),
        fetchPendingChambers(connection, req.user),
      ]);

      res.json({
        success: true,
        doctors,
        chambers,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Failed to fetch pending doctors',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

router.get(
  '/chambers/pending',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    let connection;
    try {
      connection = await getConnection();
      const chambers = await fetchPendingChambers(connection, req.user);

      res.json({
        success: true,
        chambers,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Failed to fetch pending chambers',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }
);

// ============================================================================
// 2. POST /api/v1/doctors/verify & POST /api/v1/doctors/chambers/verify
//    Requires comment on REJECTED; approving doctor approves initial chamber
// ============================================================================
async function handleVerifyDoctorOrChamber(req, res, forceChamber = false) {
  const body = req.body || {};
  const { doctor_id, chamber_id, action, comment, rejection_reason, rejection_comment } = body;

  const normalizedAction = typeof action === 'string' ? action.trim().toUpperCase() : '';
  if (!['APPROVED', 'ACTIVE', 'REJECTED'].includes(normalizedAction)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid action. Allowed values: APPROVED, REJECTED',
    });
  }

  const isReject = normalizedAction === 'REJECTED';
  const rawComment = comment ?? rejection_comment ?? rejection_reason;
  const cleanComment = isNonEmptyString(rawComment) ? rawComment.trim() : null;

  if (isReject && !cleanComment) {
    return res.status(400).json({
      success: false,
      message: 'A rejection comment is required when rejecting a doctor or chamber',
    });
  }

  const parsedChamberId = toNullableNumber(chamber_id);
  const parsedDoctorId = toNullableNumber(doctor_id);

  // Chamber-level verification path
  if (forceChamber || (parsedChamberId !== null && String(body.entity_type || '').toUpperCase() !== 'DOCTOR')) {
    if (!Number.isInteger(parsedChamberId) || parsedChamberId <= 0) {
      return res.status(400).json({ success: false, message: 'Valid chamber_id is required' });
    }

    const chamberStatus = isReject ? 'REJECTED' : 'APPROVED';
    let connection;
    try {
      connection = await getConnection();
      const chRes = await connection.execute(
        `SELECT dc.chamber_id, dc.doctor_id, dc.territory_id, dc.chamber_type,
                d.title, d.full_name, d.approval_status
         FROM doctor_chambers dc
         JOIN doctors d ON dc.doctor_id = d.doctor_id
         WHERE dc.chamber_id = :chamber_id`,
        { chamber_id: parsedChamberId }
      );
      if (chRes.rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Chamber not found' });
      }

      const ch = chRes.rows[0];
      await connection.execute(
        `UPDATE doctor_chambers
         SET status = :status,
             rejection_comment = :rejection_comment,
             updated_at = SYSTIMESTAMP
         WHERE chamber_id = :chamber_id`,
        {
          status: chamberStatus,
          rejection_comment: isReject ? cleanComment : null,
          chamber_id: parsedChamberId,
        },
        { autoCommit: false }
      );

      // If approving the initial chamber of a PENDING doctor, also activate the doctor
      if (!isReject && String(ch.APPROVAL_STATUS || '').toUpperCase() === 'PENDING') {
        await connection.execute(
          `UPDATE doctors
           SET approval_status = 'ACTIVE',
               rejection_reason = NULL,
               rejection_comment = NULL,
               updated_at = SYSTIMESTAMP
           WHERE doctor_id = :doctor_id`,
          { doctor_id: ch.DOCTOR_ID },
          { autoCommit: false }
        );
      }

      const doctorName = buildDisplayName(ch.TITLE, ch.FULL_NAME);

      await logActivity({
        conn: connection,
        actorId: req.user.mpo_id,
        actorRole: req.user.role,
        sourcePlatform: detectSourcePlatform(req, 'WEB'),
        actionType: AUDIT_ACTIONS.CHAMBER_VERIFIED,
        entityType: 'CHAMBER',
        entityId: parsedChamberId,
        territoryId: ch.TERRITORY_ID || null,
        description: `${chamberStatus} ${ch.CHAMBER_TYPE || ''} chamber for ${doctorName}`.trim(),
      });

      await connection.commit();
      return res.json({
        success: true,
        message: 'Chamber status updated successfully',
        chamber_id: parsedChamberId,
        status: chamberStatus,
      });
    } catch (error) {
      await safeRollback(connection);
      return res.status(500).json({
        success: false,
        message: 'Failed to update chamber status',
        error: error.message,
      });
    } finally {
      await closeConnection(connection);
    }
  }

  // Doctor-level verification path (cascades to pending initial chamber)
  if (!Number.isInteger(parsedDoctorId) || parsedDoctorId <= 0) {
    return res.status(400).json({ success: false, message: 'Valid doctor_id is required' });
  }

  const dbStatus = isReject ? 'REJECTED' : 'ACTIVE';
  const chamberStatus = isReject ? 'REJECTED' : 'APPROVED';

  let connection;
  try {
    connection = await getConnection();

    const docRes = await connection.execute(
      `SELECT title, full_name, territory_id FROM doctors WHERE doctor_id = :doctor_id`,
      { doctor_id: parsedDoctorId }
    );

    if (docRes.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Doctor not found',
      });
    }

    const doctorName =
      buildDisplayName(docRes.rows[0].TITLE, docRes.rows[0].FULL_NAME) || `Doctor #${parsedDoctorId}`;
    const territoryId = docRes.rows[0].TERRITORY_ID || null;
    const actionLabel = dbStatus === 'ACTIVE' ? 'APPROVED' : 'REJECTED';

    await connection.execute(
      `UPDATE doctors
       SET approval_status = :approval_status,
           rejection_reason = :rejection_reason,
           rejection_comment = :rejection_comment,
           updated_at = SYSTIMESTAMP
       WHERE doctor_id = :doctor_id`,
      {
        approval_status: dbStatus,
        rejection_reason: isReject ? cleanComment : null,
        rejection_comment: isReject ? cleanComment : null,
        doctor_id: parsedDoctorId,
      },
      { autoCommit: false }
    );

    await connection.execute(
      `UPDATE doctor_chambers
       SET status = :chamber_status,
           rejection_comment = :rejection_comment,
           updated_at = SYSTIMESTAMP
       WHERE doctor_id = :doctor_id
         AND UPPER(status) = 'PENDING'`,
      {
        chamber_status: chamberStatus,
        rejection_comment: isReject ? cleanComment : null,
        doctor_id: parsedDoctorId,
      },
      { autoCommit: false }
    );

    await logActivity({
      conn: connection,
      actorId: req.user.mpo_id,
      actorRole: req.user.role,
      sourcePlatform: detectSourcePlatform(req, 'WEB'),
      actionType: AUDIT_ACTIONS.DOCTOR_VERIFIED,
      entityType: 'DOCTOR',
      entityId: parsedDoctorId,
      territoryId,
      description: `${actionLabel} Doctor Enlistment for ${doctorName}`,
    });

    await connection.commit();

    return res.json({
      success: true,
      message: 'Doctor status updated successfully',
    });
  } catch (error) {
    await safeRollback(connection);
    return res.status(500).json({
      success: false,
      message: 'Failed to update doctor status',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
}

router.post(
  '/verify',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  (req, res) => handleVerifyDoctorOrChamber(req, res, false)
);

router.post(
  '/chambers/verify',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  (req, res) => handleVerifyDoctorOrChamber(req, res, true)
);

export default router;
