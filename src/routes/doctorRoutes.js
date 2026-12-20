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
  evaluateDoctorDuplicateMatch,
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
  validateAndNormalizeTargetBrands,
  validateChamberPhone,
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
    notes: row.NOTES || null,
    status: row.STATUS,
    rejection_comment: row.REJECTION_COMMENT || null,
    created_at: row.CREATED_AT || null,
  };
}

// Validate chamber inputs, verify territory, and upload photos BEFORE inserting rows
async function prepareChamberInput(connection, req, fallbackTerritoryId, defaultChamberType = 'Base/Regular') {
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
    { territory_id: territoryId },
    { autoCommit: false }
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

  const chamberPhone = validateChamberPhone(body.chamber_phone);
  const targetBrands = validateAndNormalizeTargetBrands(
    body.target_brands ?? body.target_brands_json,
    3
  );
  const targetBrandsJson = JSON.stringify(targetBrands);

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
  const notes = isNonEmptyString(body.notes) ? body.notes.trim().slice(0, 500) : null;

  return {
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
    notes,
  };
}

// Insert a validated row into doctor_chambers ('APPROVED' for Manager/Admin, 'PENDING' for MPO)
async function insertChamberRecord(
  connection,
  doctorId,
  chamberData,
  createdByMpoId,
  chamberStatus = 'PENDING'
) {
  const insertChamber = await connection.execute(
    `INSERT INTO doctor_chambers (
       doctor_id, chamber_type, chamber_name, chamber_address, chamber_phone,
       work_location, territory_id, visiting_shift, visiting_days, visiting_days_hours,
       patients_per_day, chamber_category, target_brands_json,
       chamber_lat, chamber_lng, gps_location_name, gps_accuracy, gps_timestamp,
       nameplate_photo_url, visiting_card_photo_url, notes, status, created_by_mpo_id
     ) VALUES (
       :doctor_id, :chamber_type, :chamber_name, :chamber_address, :chamber_phone,
       :work_location, :territory_id, :visiting_shift, :visiting_days, :visiting_days_hours,
       :patients_per_day, :chamber_category, :target_brands_json,
       :chamber_lat, :chamber_lng, :gps_location_name, :gps_accuracy, :gps_timestamp,
       :nameplate_photo_url, :visiting_card_photo_url, :notes, :status, :created_by_mpo_id
     ) RETURNING chamber_id INTO :out_chamber_id`,
    {
      doctor_id: doctorId,
      ...chamberData,
      status: chamberStatus,
      created_by_mpo_id: createdByMpoId,
      out_chamber_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
    },
    { autoCommit: false }
  );

  return {
    ...chamberData,
    status: chamberStatus,
    chamber_id: insertChamber.outBinds.out_chamber_id[0],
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
  const normalizedRole = String(role || '').trim().toUpperCase();
  const isAutoApprove = normalizedRole === 'MANAGER' || normalizedRole === 'ADMIN';
  const doctorApprovalStatus = isAutoApprove ? 'ACTIVE' : 'PENDING';
  const chamberStatus = isAutoApprove ? 'APPROVED' : 'PENDING';

  let connection;
  try {
    connection = await getConnection();

    // Mode 1: Add a new chamber to an existing doctor without altering doctor fields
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
      const chamberData = await prepareChamberInput(
        connection,
        req,
        territory_id ?? existingDoc.TERRITORY_ID,
        'Multiple/Additional'
      );
      const chamber = await insertChamberRecord(
        connection,
        existingDoctorId,
        chamberData,
        mpo_id,
        chamberStatus
      );

      const doctorName = buildDisplayName(existingDoc.TITLE, existingDoc.FULL_NAME);

      await logActivity({
        conn: connection,
        actorId: mpo_id,
        actorRole: role,
        sourcePlatform: detectSourcePlatform(req, isAutoApprove ? 'WEB' : 'APP'),
        actionType: AUDIT_ACTIONS.NEW_CHAMBER_REQUEST,
        entityType: 'CHAMBER',
        entityId: chamber.chamber_id,
        territoryId: chamber.territory_id,
        description: `${isAutoApprove ? 'Created & auto-approved' : 'Proposed'} new ${chamber.chamber_type} chamber for ${doctorName}`,
      });

      await connection.commit();

      return res.status(201).json({
        success: true,
        mode: 'CHAMBER_ADDED',
        message: isAutoApprove
          ? 'Chamber added and auto-approved.'
          : 'New chamber submitted for approval',
        doctor_id: existingDoctorId,
        chamber_id: chamber.chamber_id,
        chamber_category: chamber.chamber_category,
        status: chamberStatus,
        auto_approved: isAutoApprove,
      });
    }

    // Mode 2: Create a brand-new Doctor + initial chamber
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

    // Validate chamber fields, territory & photos BEFORE inserting the doctor row
    const chamberData = await prepareChamberInput(
      connection,
      req,
      territory_id ?? 1,
      'Base/Regular'
    );

    // Insert doctor and first chamber atomically in a single transaction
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
         :nameplate_image_url, :territory_id, :approval_status, :created_by_mpo_id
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
        hospital_name: chamberData.chamber_name,
        chamber_address: chamberData.chamber_address,
        chamber_lat: chamberData.chamber_lat,
        chamber_lng: chamberData.chamber_lng,
        visiting_days_hours: chamberData.visiting_days_hours,
        nameplate_image_url: chamberData.nameplate_photo_url,
        territory_id: chamberData.territory_id,
        approval_status: doctorApprovalStatus,
        created_by_mpo_id: mpo_id,
        out_doctor_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      },
      { autoCommit: false }
    );

    const newDoctorId = docInsert.outBinds.out_doctor_id[0];

    const chamber = await insertChamberRecord(
      connection,
      newDoctorId,
      chamberData,
      mpo_id,
      chamberStatus
    );

    await logActivity({
      conn: connection,
      actorId: mpo_id,
      actorRole: role,
      sourcePlatform: detectSourcePlatform(req, isAutoApprove ? 'WEB' : 'APP'),
      actionType: AUDIT_ACTIONS.NEW_DOCTOR_REQUEST,
      entityType: 'DOCTOR',
      entityId: newDoctorId,
      territoryId: chamber.territory_id,
      description: `${isAutoApprove ? 'Created & auto-approved' : 'Submitted'} Doctor Enlistment for ${formattedFullName}`,
    });

    await connection.commit();

    return res.status(201).json({
      success: true,
      mode: 'DOCTOR_CREATED',
      message: isAutoApprove
        ? 'Doctor and chamber created and auto-approved.'
        : 'New doctor request submitted for approval',
      doctor_id: newDoctorId,
      chamber_id: chamber.chamber_id,
      full_name: formattedFullName,
      doctor_class: qual.doctor_class,
      chamber_category: chamber.chamber_category,
      approval_status: doctorApprovalStatus,
      chamber_status: chamberStatus,
      auto_approved: isAutoApprove,
    });
  } catch (error) {
    await safeRollback(connection);
    const isClientError =
      /required|invalid|mandatory|limit|cannot|exceeds|not found|duplicate|allowed|distinct/i.test(
        error.message || ''
      );
    return res.status(isClientError ? 400 : 500).json({
      success: false,
      message: error.message || 'Failed to submit doctor or chamber request',
    });
  } finally {
    await closeConnection(connection);
  }
}

// ============================================================================
// 0. GET /api/v1/doctors/search?q=&phone=&approved_only=
//    Fuzzy Name Similarity (Priority 1) + Phone Match (Priority 2); ignores bmdc
// ============================================================================
router.get('/search', authenticateToken, async (req, res) => {
  const { q, phone, approved_only } = req.query;
  const approvedOnly = approved_only === 'true' || approved_only === '1';

  const hasQ = isNonEmptyString(q);
  const hasPhone = isNonEmptyString(phone);

  // Duplicate check requires name or phone input; approved_only=true allows returning initial list
  if (!hasQ && !hasPhone && !approvedOnly) {
    return res.json({
      success: true,
      total: 0,
      doctors: [],
    });
  }

  let connection;
  try {
    connection = await getConnection();

    const whereClause = approvedOnly
      ? `WHERE UPPER(d.approval_status) IN ('ACTIVE', 'APPROVED')`
      : '';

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
       ORDER BY d.full_name ASC`
    );

    let topMatches;
    if (!hasQ && !hasPhone && approvedOnly) {
      topMatches = docsRes.rows.slice(0, 50).map((row) => ({
        row,
        displayName: buildDisplayName(row.TITLE, row.FULL_NAME),
      }));
    } else {
      // Score, filter (nameMatched || phoneMatched), sort by priority, and cap at top 30
      const scoredMatches = [];
      for (const row of docsRes.rows) {
        const displayName = buildDisplayName(row.TITLE, row.FULL_NAME);
        const match = evaluateDoctorDuplicateMatch(
          {
            fullName: row.FULL_NAME,
            displayName,
            phoneNumber: row.PHONE_NUMBER,
          },
          { rawQ: q, rawPhone: phone }
        );
        if (match.matched) {
          scoredMatches.push({ row, displayName, match });
        }
      }

      scoredMatches.sort((a, b) => {
        if (b.match.priorityTier !== a.match.priorityTier) {
          return b.match.priorityTier - a.match.priorityTier;
        }
        if (b.match.nameScore !== a.match.nameScore) {
          return b.match.nameScore - a.match.nameScore;
        }
        if (b.match.phoneScore !== a.match.phoneScore) {
          return b.match.phoneScore - a.match.phoneScore;
        }
        return a.displayName.localeCompare(b.displayName);
      });

      topMatches = scoredMatches.slice(0, 30);
    }
    const doctorIds = topMatches.map((m) => m.row.DOCTOR_ID);
    const chambersByDoctorId = new Map();

    if (doctorIds.length > 0) {
      const chBinds = {};
      const placeholders = doctorIds.map((id, idx) => {
        const key = `did${idx}`;
        chBinds[key] = id;
        return `:${key}`;
      });
      // For approved_only=true, keep both APPROVED and PENDING chambers (exclude REJECTED)
      const statusFilter = approvedOnly
        ? `AND UPPER(dc.status) IN ('APPROVED', 'PENDING')`
        : '';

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

    const doctors = topMatches.map(({ row, displayName }) => ({
      doctor_id: row.DOCTOR_ID,
      full_name: displayName,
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
            dc.visiting_card_photo_url,
            dc.notes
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
      notes: row.NOTES || null,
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

// Helper: Parse YYYY-MM-DD date query param safely
function parseApprovalDateParam(raw, fieldName) {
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

const VALID_APPROVAL_STATUS_FILTERS = ['PENDING', 'APPROVED', 'REJECTED', 'ALL'];
const VALID_APPROVAL_TYPE_FILTERS = ['ALL', 'NEW_DOCTOR', 'ADD_CHAMBER'];

// ============================================================================
// 1B. GET /api/v1/doctors/approvals
//     Status-filtered approvals history (PENDING, APPROVED, REJECTED, ALL)
//     with counts, reviewer info, and decision_note for Web Portal
// ============================================================================
router.get(
  '/approvals',
  authenticateToken,
  authorizeRoles('MANAGER', 'ADMIN'),
  async (req, res) => {
    const rawStatus = req.query?.status;
    const rawType = req.query?.type;
    const rawSearch = req.query?.search;

    const statusFilter = isNonEmptyString(rawStatus)
      ? rawStatus.trim().toUpperCase()
      : 'PENDING';
    if (!VALID_APPROVAL_STATUS_FILTERS.includes(statusFilter)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status filter. Allowed: ${VALID_APPROVAL_STATUS_FILTERS.join(', ')}`,
      });
    }

    const typeFilter = isNonEmptyString(rawType)
      ? rawType.trim().toUpperCase()
      : 'ALL';
    if (!VALID_APPROVAL_TYPE_FILTERS.includes(typeFilter)) {
      return res.status(400).json({
        success: false,
        message: `Invalid type filter. Allowed: ${VALID_APPROVAL_TYPE_FILTERS.join(', ')}`,
      });
    }

    let fromDateStr = null;
    let toDateStr = null;
    try {
      fromDateStr = parseApprovalDateParam(req.query?.from_date, 'from_date');
      toDateStr = parseApprovalDateParam(req.query?.to_date, 'to_date');
    } catch (dateErr) {
      return res.status(400).json({
        success: false,
        message: dateErr.message,
      });
    }

    const isAdmin = req.user.role === 'ADMIN';
    const baseBinds = isAdmin
      ? {}
      : {
          manager_id: req.user.mpo_id,
          territory_id: req.user.territory_id ?? null,
        };

    const docDateExpr = `CASE WHEN UPPER(d.approval_status) = 'PENDING' THEN d.created_at ELSE COALESCE(d.updated_at, d.created_at) END`;
    const chDateExpr = `CASE WHEN UPPER(dc.status) = 'PENDING' THEN dc.created_at ELSE COALESCE(dc.updated_at, dc.created_at) END`;

    const docConditions = [
      `UPPER(d.approval_status) IN ('PENDING', 'ACTIVE', 'APPROVED', 'REJECTED')`,
    ];
    const chConditions = [
      `UPPER(dc.status) IN ('PENDING', 'APPROVED', 'REJECTED')`,
      // Exclude initial chamber rows bundled with NEW_DOCTOR (pending, rejected cascade, or initial approved)
      `NOT (
        dc.chamber_id = (SELECT MIN(dc0.chamber_id) FROM doctor_chambers dc0 WHERE dc0.doctor_id = dc.doctor_id)
        AND NOT EXISTS (
          SELECT 1
          FROM activity_logs alc
          WHERE alc.entity_type = 'CHAMBER'
            AND alc.entity_id = dc.chamber_id
            AND alc.action_type IN ('NEW_CHAMBER_REQUEST', 'CHAMBER_VERIFIED')
        )
      )`,
      `NOT (UPPER(dc.status) = 'PENDING' AND UPPER(d.approval_status) = 'PENDING')`,
      `NOT (UPPER(dc.status) = 'REJECTED' AND UPPER(d.approval_status) = 'REJECTED')`,
    ];

    if (!isAdmin) {
      docConditions.push('(u.manager_id = :manager_id OR d.territory_id = :territory_id)');
      chConditions.push('(u.manager_id = :manager_id OR dc.territory_id = :territory_id)');
    }

    if (fromDateStr) {
      baseBinds.from_date = fromDateStr;
      docConditions.push(`TRUNC(CAST(${docDateExpr} AS DATE)) >= TO_DATE(:from_date, 'YYYY-MM-DD')`);
      chConditions.push(`TRUNC(CAST(${chDateExpr} AS DATE)) >= TO_DATE(:from_date, 'YYYY-MM-DD')`);
    }

    if (toDateStr) {
      baseBinds.to_date = toDateStr;
      docConditions.push(`TRUNC(CAST(${docDateExpr} AS DATE)) <= TO_DATE(:to_date, 'YYYY-MM-DD')`);
      chConditions.push(`TRUNC(CAST(${chDateExpr} AS DATE)) <= TO_DATE(:to_date, 'YYYY-MM-DD')`);
    }

    let connection;
    try {
      connection = await getConnection();

      const [doctorsRes, chambersRes] = await Promise.all([
        connection.execute(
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
                  d.rejection_reason,
                  d.rejection_comment,
                  d.created_at,
                  d.updated_at,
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
                  dc.visiting_card_photo_url,
                  dc.notes,
                  (
                    SELECT rev.full_name
                    FROM activity_logs al
                    JOIN mpo_users rev ON al.actor_id = rev.mpo_id
                    WHERE al.entity_type = 'DOCTOR'
                      AND al.entity_id = d.doctor_id
                      AND al.action_type = 'DOCTOR_VERIFIED'
                    ORDER BY al.created_at DESC
                    FETCH FIRST 1 ROW ONLY
                  ) AS reviewed_by_name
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
           WHERE ${docConditions.join(' AND ')}`,
          baseBinds
        ),
        connection.execute(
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
                  (
                    SELECT rev.full_name
                    FROM activity_logs al
                    JOIN mpo_users rev ON al.actor_id = rev.mpo_id
                    WHERE al.entity_type = 'CHAMBER'
                      AND al.entity_id = dc.chamber_id
                      AND al.action_type = 'CHAMBER_VERIFIED'
                    ORDER BY al.created_at DESC
                    FETCH FIRST 1 ROW ONLY
                  ) AS reviewed_by_name
           FROM doctor_chambers dc
           JOIN doctors d ON dc.doctor_id = d.doctor_id
           LEFT JOIN territories t ON dc.territory_id = t.territory_id
           LEFT JOIN mpo_users u ON COALESCE(dc.created_by_mpo_id, d.created_by_mpo_id) = u.mpo_id
           WHERE ${chConditions.join(' AND ')}`,
          baseBinds
        ),
      ]);

      const doctorItems = doctorsRes.rows.map((row) => {
        const rawStatus = String(row.APPROVAL_STATUS || 'PENDING').toUpperCase();
        const status = rawStatus === 'ACTIVE' ? 'APPROVED' : rawStatus;
        const nameplateUrl = row.NAMEPLATE_PHOTO_URL || row.NAMEPLATE_IMAGE_URL || null;
        const decisionNote =
          status === 'REJECTED'
            ? row.REJECTION_COMMENT || row.REJECTION_REASON || null
            : status === 'APPROVED'
              ? row.REJECTION_COMMENT || null
              : null;

        return {
          request_type: 'NEW_DOCTOR',
          status,
          doctor_id: row.DOCTOR_ID,
          chamber_id: row.CHAMBER_ID ?? null,
          full_name: buildDisplayName(row.TITLE, row.FULL_NAME),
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
          visiting_card_photo_url: row.VISITING_CARD_PHOTO_URL || null,
          notes: row.NOTES || null,
          submitted_by_name: row.SUBMITTED_BY_NAME || null,
          territory_name: row.TERRITORY_NAME || null,
          created_at: row.CREATED_AT || null,
          reviewed_at: status === 'PENDING' ? null : row.UPDATED_AT || row.CREATED_AT || null,
          reviewed_by_name: status === 'PENDING' ? null : row.REVIEWED_BY_NAME || null,
          decision_note: decisionNote,
        };
      });

      const chamberItems = chambersRes.rows.map((row) => {
        const status = String(row.STATUS || 'PENDING').toUpperCase();
        const mapped = mapChamberRow(row);
        const decisionNote =
          status === 'PENDING' ? null : row.REJECTION_COMMENT || null;

        return {
          ...mapped,
          request_type: 'ADD_CHAMBER',
          status,
          doctor_id: row.DOCTOR_ID,
          chamber_id: row.CHAMBER_ID,
          full_name: buildDisplayName(row.TITLE, row.DOCTOR_FULL_NAME),
          bmdc_reg_no: row.BMDC_REG_NO || null,
          phone_number: row.PHONE_NUMBER || null,
          degree: row.DEGREE,
          specialty: row.SPECIALTY,
          designation: row.DESIGNATION || null,
          doctor_class: row.DOCTOR_CLASS || null,
          nameplate_image_url: mapped.nameplate_photo_url || null,
          submitted_by_name: row.SUBMITTED_BY_NAME || null,
          created_at: row.CREATED_AT || null,
          reviewed_at: status === 'PENDING' ? null : row.UPDATED_AT || row.CREATED_AT || null,
          reviewed_by_name: status === 'PENDING' ? null : row.REVIEWED_BY_NAME || null,
          decision_note: decisionNote,
        };
      });

      const allScopedItems = [...doctorItems, ...chamberItems];

      const counts = {
        pending: allScopedItems.filter((item) => item.status === 'PENDING').length,
        approved: allScopedItems.filter((item) => item.status === 'APPROVED').length,
        rejected: allScopedItems.filter((item) => item.status === 'REJECTED').length,
      };

      const searchTerm = isNonEmptyString(rawSearch) ? rawSearch.trim().toLowerCase() : '';

      const filteredItems = allScopedItems
        .filter((item) => {
          if (statusFilter !== 'ALL' && item.status !== statusFilter) return false;
          if (typeFilter !== 'ALL' && item.request_type !== typeFilter) return false;
          if (searchTerm) {
            const haystack = [
              item.full_name,
              item.phone_number,
              item.bmdc_reg_no,
              item.chamber_name,
              item.submitted_by_name,
            ]
              .filter(Boolean)
              .join(' ')
              .toLowerCase();
            if (!haystack.includes(searchTerm)) return false;
          }
          return true;
        })
        .sort((a, b) => {
          const aTime = new Date(a.reviewed_at || a.created_at || 0).getTime();
          const bTime = new Date(b.reviewed_at || b.created_at || 0).getTime();
          return bTime - aTime;
        });

      res.json({
        success: true,
        counts,
        items: filteredItems,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Failed to load approvals history',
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
  const {
    doctor_id,
    chamber_id,
    action,
    comment,
    approval_note,
    rejection_reason,
    rejection_comment,
  } = body;

  const normalizedAction = typeof action === 'string' ? action.trim().toUpperCase() : '';
  if (!['APPROVED', 'ACTIVE', 'REJECTED'].includes(normalizedAction)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid action. Allowed values: APPROVED, REJECTED',
    });
  }

  const isReject = normalizedAction === 'REJECTED';
  const rawComment = isReject
    ? comment ?? rejection_comment ?? rejection_reason
    : approval_note ?? comment;
  const cleanComment = isNonEmptyString(rawComment) ? rawComment.trim().slice(0, 490) : null;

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
          rejection_comment: cleanComment,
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
               rejection_comment = :approval_note,
               updated_at = SYSTIMESTAMP
           WHERE doctor_id = :doctor_id`,
          {
            approval_note: cleanComment,
            doctor_id: ch.DOCTOR_ID,
          },
          { autoCommit: false }
        );
      }

      const doctorName = buildDisplayName(ch.TITLE, ch.FULL_NAME);
      const baseDesc = `${chamberStatus} ${ch.CHAMBER_TYPE || ''} chamber for ${doctorName}`.trim();

      await logActivity({
        conn: connection,
        actorId: req.user.mpo_id,
        actorRole: req.user.role,
        sourcePlatform: detectSourcePlatform(req, 'WEB'),
        actionType: AUDIT_ACTIONS.CHAMBER_VERIFIED,
        entityType: 'CHAMBER',
        entityId: parsedChamberId,
        territoryId: ch.TERRITORY_ID || null,
        description: cleanComment ? `${baseDesc} — Note: ${cleanComment}` : baseDesc,
      });

      await connection.commit();
      return res.json({
        success: true,
        message: 'Chamber status updated successfully',
        chamber_id: parsedChamberId,
        status: chamberStatus,
        decision_note: cleanComment,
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
        rejection_comment: cleanComment,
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
        rejection_comment: cleanComment,
        doctor_id: parsedDoctorId,
      },
      { autoCommit: false }
    );

    const baseDesc = `${actionLabel} Doctor Enlistment for ${doctorName}`;

    await logActivity({
      conn: connection,
      actorId: req.user.mpo_id,
      actorRole: req.user.role,
      sourcePlatform: detectSourcePlatform(req, 'WEB'),
      actionType: AUDIT_ACTIONS.DOCTOR_VERIFIED,
      entityType: 'DOCTOR',
      entityId: parsedDoctorId,
      territoryId,
      description: cleanComment ? `${baseDesc} — Note: ${cleanComment}` : baseDesc,
    });

    await connection.commit();

    return res.json({
      success: true,
      message: 'Doctor status updated successfully',
      decision_note: cleanComment,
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
