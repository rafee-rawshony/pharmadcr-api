export const QUALIFICATION_REFERENCE = {
  non_qualified_map: {
    BAMS: 'Ayurvedic Physician',
    BHMS: 'Homeopathic Physician',
    BHS: 'Bachelor of Health Science',
    DDT: 'Diploma in Dental Technology',
    DHMS: 'Diploma in Homeopathic Medicine & Surgery',
    DMA: 'Diploma in Medical Assistant',
    DMF: 'Diploma in Medical Faculty',
    DMS: 'Diploma in Medical Science',
    LMAF: 'Local Medical Assistant & Family Planning',
    LMP: 'Licensed Medical Practitioner',
    MVBV: 'Village Medical Practitioner',
    RMP: 'Rural Medical Practitioner',
  },
  qualified_degrees: ['MBBS', 'BDS'],
  specialize_degrees: [
    'FCPS',
    'MD',
    'MS',
    'MRCP',
    'FRCS',
    'MCPS',
    'MPhil',
    'MPH',
    'DGO',
    'DCH',
    'D-Card',
    'D-Ortho',
    'DDV',
    'DO',
    'DLO',
    'DTCD',
    'DA',
    'CCD',
    'DDS',
    'PGT',
  ],
  specialties: [
    'Medicine',
    'Internal Medicine',
    'Cardiology',
    'Neurology',
    'Nephrology',
    'Gastroenterology',
    'Endocrinology & Diabetology',
    'Pulmonology / Chest Diseases',
    'Dermatology & Venereology',
    'Psychiatry',
    'Pediatrics',
    'Neonatology',
    'General Surgery',
    'Orthopedic Surgery',
    'Gynecology & Obstetrics',
    'ENT (Otolaryngology)',
    'Ophthalmology',
    'Urology',
    'Oncology',
    'Hematology',
    'Rheumatology',
    'Anesthesiology',
    'Radiology & Imaging',
    'Physical Medicine & Rehabilitation',
    'General Practitioner',
    'Dental Surgeon',
    'Oral & Maxillofacial Surgery',
    'Orthodontics',
    'Conservative Dentistry & Endodontics',
    'Prosthodontics',
  ],
  qualified_designations: [
    'Professor',
    'Associate Professor',
    'Assistant Professor',
    'Senior Consultant',
    'Junior Consultant',
    'Consultant',
    'Registrar',
    'Assistant Registrar',
    'Medical Officer',
    'IMO',
    'General Practitioner',
    'Dental Surgeon',
  ],
};

export const VALID_CHAMBER_TYPES = ['Base/Regular', 'Multiple/Additional', 'Migratory/Guest'];
export const VALID_WORK_LOCATIONS = ['Head Quarter', 'Ex-Head Quarter'];
export const VALID_GENDERS = ['Male', 'Female', 'Other'];
export const VALID_RELIGIONS = ['Islam', 'Hinduism', 'Christianity', 'Buddhism', 'Other'];
export const MAX_ALLOWED_GPS_ACCURACY_METERS = 50;

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function toNullableNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function parseCoordinate(value, min, max) {
  const num = toNullableNumber(value);
  if (num === null || num < min || num > max) return null;
  return num;
}

// Auto-format doctor name to UPPERCASE and ensure it starts with 'DR. '
export function formatDoctorName(rawName) {
  if (!isNonEmptyString(rawName)) {
    throw new Error('Doctor full_name is required');
  }
  let cleaned = rawName.trim().replace(/\s+/g, ' ').toUpperCase();
  cleaned = cleaned.replace(/^(DR\.?\s*)+/i, '').trim();
  if (!cleaned) {
    throw new Error('Doctor full_name is required');
  }
  return `DR. ${cleaned}`;
}

// BMDC Code: optional when is_qualified = 0; otherwise strip spaces, uppercase, validate ^[ABDF][0-9]{3,6}$
export function normalizeAndValidateBmdc(rawBmdc, isQualified) {
  const hasValue = rawBmdc !== undefined && rawBmdc !== null && String(rawBmdc).trim() !== '';
  if (!hasValue) {
    if (isQualified) {
      throw new Error('BMDC code is required for qualified doctors');
    }
    return null;
  }

  const normalized = String(rawBmdc).replace(/\s+/g, '').toUpperCase();
  if (!/^[ABDF][0-9]{3,6}$/.test(normalized)) {
    throw new Error(
      'Invalid BMDC code. Must start with A, B, D, or F followed by 3 to 6 digits without hyphens (e.g., A12345)'
    );
  }
  return normalized;
}

// Phone Number: validate ^01[0-9]{9}$
export function validatePhoneNumber(rawPhone, required = true) {
  const hasValue = rawPhone !== undefined && rawPhone !== null && String(rawPhone).trim() !== '';
  if (!hasValue) {
    if (required) {
      throw new Error('phone_number is required (format: 01XXXXXXXXX)');
    }
    return null;
  }

  const cleaned = String(rawPhone).replace(/\s+/g, '');
  if (!/^01[0-9]{9}$/.test(cleaned)) {
    throw new Error('Invalid phone_number. Must be 11 digits matching ^01[0-9]{9}$');
  }
  return cleaned;
}

export function parseStringArray(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) {
    return value.map((v) => String(v || '').trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((v) => String(v || '').trim()).filter(Boolean);
        }
      } catch {
        // Fallback to comma splitting
      }
    }
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

// Auto-compute doctor_class ('A'|'B'|'C'), doctor_type, specialty, and designation
export function resolveDoctorQualification({
  is_qualified,
  degree,
  specialize_degrees,
  specialty,
  designation,
}) {
  const isQualifiedNum =
    is_qualified === 0 ||
    is_qualified === '0' ||
    is_qualified === false ||
    String(is_qualified).trim().toLowerCase() === 'false'
      ? 0
      : 1;

  if (!isNonEmptyString(degree)) {
    throw new Error('Doctor degree is required');
  }
  const cleanDegree = degree.trim();
  const upperDegree = cleanDegree.toUpperCase();
  const specDegrees = isQualifiedNum === 1 ? parseStringArray(specialize_degrees) : [];

  let doctorClass;
  if (isQualifiedNum === 0) {
    doctorClass = 'C';
  } else if (specDegrees.length >= 1) {
    doctorClass = 'A';
  } else {
    doctorClass = 'B';
  }

  let resolvedSpecialty = isNonEmptyString(specialty) ? specialty.trim() : '';
  if (doctorClass === 'B') {
    if (upperDegree === 'MBBS') {
      resolvedSpecialty = 'General Practitioner';
    } else if (upperDegree === 'BDS') {
      resolvedSpecialty = 'Dental Surgeon';
    } else if (!resolvedSpecialty) {
      resolvedSpecialty = 'General Practitioner';
    }
  } else if (doctorClass === 'C') {
    if (!resolvedSpecialty) {
      resolvedSpecialty =
        QUALIFICATION_REFERENCE.non_qualified_map[upperDegree] || 'Non-Qualified Practitioner';
    }
  } else if (!resolvedSpecialty) {
    throw new Error('Specialty is required for qualified specialist doctors');
  }

  let resolvedDesignation = isNonEmptyString(designation) ? designation.trim() : '';
  if (isQualifiedNum === 0) {
    resolvedDesignation =
      QUALIFICATION_REFERENCE.non_qualified_map[upperDegree] ||
      resolvedDesignation ||
      'Non-Qualified Practitioner';
  } else if (!resolvedDesignation) {
    resolvedDesignation = doctorClass === 'B' ? resolvedSpecialty : 'Consultant';
  }

  return {
    is_qualified: isQualifiedNum,
    degree: cleanDegree,
    specialize_degrees: specDegrees,
    doctor_class: doctorClass,
    doctor_type: `CATEGORY_${doctorClass}`,
    specialty: resolvedSpecialty,
    designation: resolvedDesignation,
  };
}

// Auto-compute chamber_category from patients_per_day: <=10 -> C, 11..20 -> B, >=21 -> A
export function computeChamberCategory(patientsPerDay) {
  const num = toNullableNumber(patientsPerDay);
  if (num === null || num < 0) {
    throw new Error('Valid patients_per_day (>= 0) is required');
  }
  const rounded = Math.round(num);
  if (rounded <= 10) return 'C';
  if (rounded <= 20) return 'B';
  return 'A';
}

export function validateGpsAccuracy(rawAccuracy) {
  const acc = toNullableNumber(rawAccuracy);
  if (acc === null) return null;
  if (acc < 0) {
    throw new Error('gps_accuracy cannot be negative');
  }
  if (acc > MAX_ALLOWED_GPS_ACCURACY_METERS) {
    throw new Error(
      `GPS accuracy (${acc}m) exceeds the ${MAX_ALLOWED_GPS_ACCURACY_METERS}m limit. Please move to an open area and try again.`
    );
  }
  return acc;
}

export function normalizeEnumOption(value, allowedList, fieldName, fallback = null) {
  if (!isNonEmptyString(value)) return fallback;
  const trimmed = value.trim();
  const match = allowedList.find((item) => item.toLowerCase() === trimmed.toLowerCase());
  if (!match) {
    throw new Error(`Invalid ${fieldName}. Allowed values: ${allowedList.join(', ')}`);
  }
  return match;
}

export function normalizeVisitingShift(value, required = false) {
  if (!isNonEmptyString(value)) {
    if (required) throw new Error('visiting_shift is required (Morning or Evening)');
    return null;
  }
  const upper = value.trim().toUpperCase();
  if (upper === 'MORNING') return 'Morning';
  if (upper === 'EVENING') return 'Evening';
  throw new Error('Invalid visiting_shift. Allowed values: Morning, Evening');
}

export function normalizeVisitingDays(value) {
  const days = parseStringArray(value);
  return days.length > 0 ? days.join(',') : null;
}

export function safeJsonParseArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function normalizeTargetBrands(raw) {
  const items = safeJsonParseArray(raw);
  return items
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const productId = toNullableNumber(item.product_id ?? item.id);
      const brandName = isNonEmptyString(item.brand_name)
        ? item.brand_name.trim()
        : isNonEmptyString(item.name)
          ? item.name.trim()
          : null;
      if (!productId && !brandName) return null;
      return {
        product_id: productId,
        brand_name: brandName,
      };
    })
    .filter(Boolean);
}

export function normalizePromotionalItems(raw) {
  const items = safeJsonParseArray(raw);
  return items
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const qty = toNullableNumber(item.quantity ?? item.qty_given ?? item.qty);
      if (qty !== null && qty <= 0) return null;
      const itemId = toNullableNumber(item.item_id ?? item.gift_id ?? item.id);
      const name = isNonEmptyString(item.name)
        ? item.name.trim()
        : isNonEmptyString(item.gift_name)
          ? item.gift_name.trim()
          : null;
      if (!itemId && !name) return null;
      return {
        item_id: itemId,
        gift_id: itemId,
        name,
        quantity: qty !== null ? Math.max(1, Math.floor(qty)) : 1,
      };
    })
    .filter(Boolean);
}
