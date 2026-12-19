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

// BMDC Code: optional for all doctors; when provided, strip spaces, uppercase, validate ^[ABDF][0-9]{3,6}$
export function normalizeAndValidateBmdc(rawBmdc) {
  const hasValue = rawBmdc !== undefined && rawBmdc !== null && String(rawBmdc).trim() !== '';
  if (!hasValue) {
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

// Validate chamber_phone: mandatory, digits-only check (e.g. ^01[0-9]{9}$ or 7-15 digit phone)
export function validateChamberPhone(rawPhone) {
  const hasValue = rawPhone !== undefined && rawPhone !== null && String(rawPhone).trim() !== '';
  if (!hasValue) {
    throw new Error('chamber_phone is required');
  }
  const cleaned = String(rawPhone).trim();
  if (!/^[0-9]{7,15}$/.test(cleaned) || (cleaned.startsWith('01') && !/^01[0-9]{9}$/.test(cleaned))) {
    throw new Error('Invalid chamber_phone. Must contain digits only (e.g., 01712345678)');
  }
  return cleaned;
}

export function normalizeVisitingShift(value, required = false) {
  if (!isNonEmptyString(value)) {
    if (required) throw new Error('visiting_shift is required (Morning, Evening, or Both)');
    return null;
  }
  const upper = value.trim().toUpperCase();
  if (upper === 'MORNING') return 'Morning';
  if (upper === 'EVENING') return 'Evening';
  if (upper === 'BOTH') return 'Both';
  throw new Error('Invalid visiting_shift. Allowed values: Morning, Evening, Both');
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
      if (typeof item === 'number' && Number.isFinite(item)) {
        return { product_id: item, brand_name: null };
      }
      if (typeof item === 'string' && item.trim()) {
        return { product_id: null, brand_name: item.trim() };
      }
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

// Strict validator for chamber creation: >= 3 distinct target brands, no duplicates
export function validateAndNormalizeTargetBrands(raw, minCount = 3) {
  const rawItems = safeJsonParseArray(raw);
  if (rawItems.length === 0) {
    throw new Error(`At least ${minCount} distinct target brands are required`);
  }

  const normalized = [];
  const seenIds = new Set();
  const seenNames = new Set();

  for (const item of rawItems) {
    let productId = null;
    let brandName = null;

    if (typeof item === 'number' && Number.isFinite(item) && item > 0) {
      productId = item;
    } else if (typeof item === 'string' && item.trim()) {
      brandName = item.trim();
    } else if (item && typeof item === 'object') {
      productId = toNullableNumber(item.product_id ?? item.id);
      brandName = isNonEmptyString(item.brand_name)
        ? item.brand_name.trim()
        : isNonEmptyString(item.name)
          ? item.name.trim()
          : null;
    }

    if (!productId && !brandName) {
      throw new Error('Invalid target_brands entry. Each item must include product_id or brand_name');
    }

    if (productId !== null) {
      if (seenIds.has(productId)) {
        throw new Error('Duplicate target brands are not allowed in target_brands');
      }
      seenIds.add(productId);
    }

    if (brandName) {
      const lowerName = brandName.toLowerCase();
      if (seenNames.has(lowerName)) {
        throw new Error('Duplicate target brands are not allowed in target_brands');
      }
      seenNames.add(lowerName);
    }

    normalized.push({
      product_id: productId,
      brand_name: brandName,
    });
  }

  if (normalized.length < minCount) {
    throw new Error(`At least ${minCount} distinct target brands are required`);
  }

  return normalized;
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

// ============================================================================
// Fuzzy Doctor Name Similarity & Priority Scoring Helpers
// ============================================================================

// Uppercase, strip leading DR./DR, remove all spaces, dots, and hyphens
export function normalizeName(raw) {
  if (!isNonEmptyString(raw)) return '';
  let upper = raw.trim().toUpperCase().replace(/\s+/g, ' ');
  upper = upper.replace(/^(DR\.?\s*)+/i, '');
  return upper.replace(/[\s.-]+/g, '');
}

// Collapse consecutive duplicate letters (e.g., RAFEEHASSAN -> RAFEHASAN)
export function collapseRepeats(str) {
  if (!str) return '';
  return String(str).replace(/(.)\1+/g, '$1');
}

function extractNameTokens(raw) {
  if (!isNonEmptyString(raw)) return [];
  const withoutDr = raw
    .trim()
    .toUpperCase()
    .replace(/^(DR\.?\s*)+/i, '')
    .trim();
  return withoutDr
    .split(/[\s.-]+/)
    .map((t) => t.replace(/[^A-Z0-9]/g, ''))
    .filter((t) => t.length >= 3);
}

function levenshteinDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array(n + 1);

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

// Normalized Levenshtein similarity between 0.0 and 1.0
export function similarityScore(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 && !s2) return 1;
  if (!s1 || !s2) return 0;
  const maxLen = Math.max(s1.length, s2.length);
  return 1 - levenshteinDistance(s1, s2) / maxLen;
}

function scoreSingleNameVariant(rawDocName, normQ, collapsedQ, qTokens) {
  const normDoc = normalizeName(rawDocName);
  if (!normDoc || !normQ) return { matched: false, score: 0 };

  const collapsedDoc = collapseRepeats(normDoc);

  if (normDoc === normQ) {
    return { matched: true, score: 100 };
  }
  if (collapsedDoc === collapsedQ) {
    return { matched: true, score: 95 };
  }
  if (normDoc.includes(normQ) || normQ.includes(normDoc)) {
    const ratio = Math.min(normQ.length, normDoc.length) / Math.max(normQ.length, normDoc.length, 1);
    return { matched: true, score: 85 + Math.round(ratio * 10) };
  }
  if (collapsedDoc.includes(collapsedQ) || collapsedQ.includes(collapsedDoc)) {
    const ratio =
      Math.min(collapsedQ.length, collapsedDoc.length) / Math.max(collapsedQ.length, collapsedDoc.length, 1);
    return { matched: true, score: 80 + Math.round(ratio * 10) };
  }

  let bestScore = 0;
  const fullSim = similarityScore(collapsedDoc, collapsedQ);
  if (fullSim >= 0.72) {
    bestScore = Math.max(bestScore, Math.round(fullSim * 80));
  }

  if (qTokens.length > 0) {
    const docTokens = extractNameTokens(rawDocName);
    for (const qt of qTokens) {
      const cqt = collapseRepeats(qt);
      for (const dt of docTokens) {
        const cdt = collapseRepeats(dt);
        if (cdt === cqt) {
          bestScore = Math.max(bestScore, 76);
        } else {
          const tokenSim = similarityScore(cdt, cqt);
          if (tokenSim >= 0.8) {
            bestScore = Math.max(bestScore, Math.round(tokenSim * 75));
          }
        }
      }
    }
  }

  return bestScore > 0 ? { matched: true, score: bestScore } : { matched: false, score: 0 };
}

export function evaluateDoctorDuplicateMatch(
  { fullName, displayName, phoneNumber },
  { rawQ, rawPhone }
) {
  let nameMatched = false;
  let nameScore = 0;

  if (isNonEmptyString(rawQ)) {
    const normQ = normalizeName(rawQ);
    if (/[A-Z]/.test(normQ)) {
      const collapsedQ = collapseRepeats(normQ);
      const qTokens = extractNameTokens(rawQ);
      const v1 = scoreSingleNameVariant(fullName, normQ, collapsedQ, qTokens);
      const v2 = scoreSingleNameVariant(displayName, normQ, collapsedQ, qTokens);
      nameMatched = v1.matched || v2.matched;
      nameScore = Math.max(v1.score, v2.score);
    }
  }

  let phoneMatched = false;
  let phoneScore = 0;
  const docDigits = String(phoneNumber || '').replace(/\D/g, '');
  const phoneCandidates = [];
  if (isNonEmptyString(rawPhone)) {
    const pDigits = rawPhone.replace(/\D/g, '');
    if (pDigits) phoneCandidates.push(pDigits);
  }
  if (isNonEmptyString(rawQ)) {
    const qDigits = rawQ.replace(/\D/g, '');
    if (qDigits.length >= 5) phoneCandidates.push(qDigits);
  }

  if (docDigits && phoneCandidates.length > 0) {
    for (const cand of phoneCandidates) {
      if (docDigits === cand) {
        phoneMatched = true;
        phoneScore = Math.max(phoneScore, 100);
      } else if (cand.length >= 5 && docDigits.includes(cand)) {
        phoneMatched = true;
        phoneScore = Math.max(phoneScore, 80);
      }
    }
  }

  // Priority tiers: 3 = Name+Phone, 2 = Name only (Priority 1), 1 = Phone only (Priority 2)
  const priorityTier =
    nameMatched && phoneMatched ? 3 : nameMatched ? 2 : phoneMatched ? 1 : 0;

  return {
    matched: nameMatched || phoneMatched,
    priorityTier,
    nameScore,
    phoneScore,
  };
}
