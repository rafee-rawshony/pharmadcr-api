import 'dotenv/config';
import { getConnection, closeConnection, closePool } from '../src/config/db.js';

const MORNING_INSTITUTES_SEED = [
  { name: 'N/A', address: 'Private Chamber' },
  { name: 'Dhaka Medical College Hospital (DMCH)', address: 'Secretariat Road, Dhaka-1000' },
  { name: 'Sir Salimullah Medical College Mitford Hospital (SSMC)', address: 'Mitford Road, Dhaka-1100' },
  { name: 'Shaheed Suhrawardy Medical College Hospital (ShSMC)', address: 'Sher-e-Bangla Nagar, Dhaka-1207' },
  { name: 'Chattogram Medical College Hospital (CMCH)', address: 'K.B. Fazlul Kader Road, Chattogram' },
  { name: 'Rajshahi Medical College Hospital (RMCH)', address: 'Laxmipur, Rajshahi' },
  { name: 'Sylhet MAG Osmani Medical College Hospital (SOMCH)', address: 'Kajalshah, Sylhet' },
  { name: 'Mymensingh Medical College Hospital (MMCH)', address: 'Charpara, Mymensingh' },
  { name: 'Khulna Medical College Hospital (KMCH)', address: 'Boyra, Khulna' },
  { name: 'Sher-e-Bangla Medical College Hospital (SBMCH)', address: 'Band Road, Barishal' },
  { name: 'Cumilla Medical College Hospital (CoMCH)', address: 'Kuchaitoli, Cumilla' },
  { name: 'Rangpur Medical College Hospital (RpMCH)', address: 'Dhap, Rangpur' },
  { name: 'Shaheed Ziaur Rahman Medical College Hospital (SZMC)', address: 'Silimpur, Bogura' },
  { name: 'Mugda Medical College Hospital (MuMCH)', address: 'Mugda, Dhaka-1214' },
  { name: 'Kurmitola General Hospital', address: 'Cantonment, Dhaka-1206' },
  { name: 'Bangabandhu Sheikh Mujib Medical University (BSMMU)', address: 'Shahbagh, Dhaka-1000' },
  { name: 'BIRDEM General Hospital', address: 'Shahbagh, Dhaka-1000' },
  { name: 'National Institute of Cardiovascular Diseases (NICVD)', address: 'Sher-e-Bangla Nagar, Dhaka-1207' },
  { name: 'National Institute of Traumatology and Orthopaedic Rehabilitation (NITOR)', address: 'Sher-e-Bangla Nagar, Dhaka-1207' },
  { name: 'National Institute of Kidney Diseases & Urology (NIKDU)', address: 'Sher-e-Bangla Nagar, Dhaka-1207' },
  { name: 'National Institute of Diseases of the Chest and Hospital (NIDCH)', address: 'Mohakhali, Dhaka-1212' },
  { name: 'National Institute of Neurosciences & Hospital (NINS)', address: 'Agargaon, Dhaka-1207' },
  { name: 'Bangladesh Shishu Hospital & Institute', address: 'Sher-e-Bangla Nagar, Dhaka-1207' },
  { name: 'Square Hospitals Ltd.', address: '18/F Bir Uttam Qazi Nuruzzaman Sarak, Panthapath, Dhaka' },
  { name: 'Evercare Hospital Dhaka', address: 'Plot 81, Block E, Bashundhara R/A, Dhaka-1229' },
  { name: 'United Hospital Ltd.', address: 'Plot 15, Road 71, Gulshan-2, Dhaka-1212' },
  { name: 'Popular Medical College & Hospital', address: 'House 25, Road 2, Dhanmondi, Dhaka-1205' },
  { name: 'Ibn Sina Specialized Hospital', address: 'House 68, Road 15/A, Dhanmondi, Dhaka-1209' },
  { name: 'Labaid Specialized Hospital', address: 'House 6, Road 4, Dhanmondi, Dhaka-1205' },
  { name: 'Holy Family Red Crescent Medical College Hospital', address: 'Eskaton Garden Road, Dhaka-1000' },
  { name: 'Anwer Khan Modern Medical College Hospital', address: 'House 17, Road 8, Dhanmondi, Dhaka-1205' },
];

async function tableExists(conn, tableName) {
  const res = await conn.execute(
    `SELECT COUNT(*) AS cnt FROM user_tables WHERE table_name = :table_name`,
    { table_name: tableName.toUpperCase() }
  );
  return Number(res.rows[0]?.CNT || 0) > 0;
}

async function columnExists(conn, tableName, colName) {
  const res = await conn.execute(
    `SELECT COUNT(*) AS cnt FROM user_tab_columns WHERE table_name = :table_name AND column_name = :col_name`,
    { table_name: tableName.toUpperCase(), col_name: colName.toUpperCase() }
  );
  return Number(res.rows[0]?.CNT || 0) > 0;
}

async function ensureColumn(conn, tableName, colName, colDef) {
  const exists = await columnExists(conn, tableName, colName);
  if (exists) {
    console.log(`  [skip] ${tableName}.${colName} already exists`);
    return false;
  }
  try {
    await conn.execute(`ALTER TABLE ${tableName} ADD (${colName} ${colDef})`);
    console.log(`  [added] ${tableName}.${colName} (${colDef})`);
    return true;
  } catch (err) {
    // Ignore ORA-01430 (column already exists)
    if (String(err.message || '').includes('ORA-01430')) {
      console.log(`  [skip] ${tableName}.${colName} already exists`);
      return false;
    }
    throw err;
  }
}

async function ensureNullable(conn, tableName, colName) {
  const res = await conn.execute(
    `SELECT nullable FROM user_tab_columns WHERE table_name = :table_name AND column_name = :col_name`,
    { table_name: tableName.toUpperCase(), col_name: colName.toUpperCase() }
  );
  if (res.rows.length > 0 && res.rows[0].NULLABLE === 'N') {
    await conn.execute(`ALTER TABLE ${tableName} MODIFY (${colName} NULL)`);
    console.log(`  [modified] ${tableName}.${colName} -> NULLABLE`);
  }
}

async function runSchemaUpdate() {
  let conn;
  try {
    conn = await getConnection();
    console.log('Connected to Oracle DB. Applying safe in-place schema updates...');

    // 1. morning_institutes table + seed data
    console.log('\n[1/4] Checking morning_institutes table...');
    if (!(await tableExists(conn, 'MORNING_INSTITUTES'))) {
      await conn.execute(`
        CREATE TABLE morning_institutes (
          institute_id NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
          name VARCHAR2(255) NOT NULL UNIQUE,
          address VARCHAR2(500),
          is_active NUMBER(1) DEFAULT 1 NOT NULL,
          created_at TIMESTAMP(6) WITH TIME ZONE DEFAULT SYSTIMESTAMP
        )
      `);
      console.log('  [created] table morning_institutes');
    } else {
      console.log('  [skip] table morning_institutes already exists');
      await ensureColumn(conn, 'morning_institutes', 'address', 'VARCHAR2(500)');
      await ensureColumn(conn, 'morning_institutes', 'is_active', 'NUMBER(1) DEFAULT 1 NOT NULL');
    }

    let seededCount = 0;
    for (const item of MORNING_INSTITUTES_SEED) {
      const existing = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM morning_institutes WHERE UPPER(name) = UPPER(:name)`,
        { name: item.name }
      );
      if (Number(existing.rows[0]?.CNT || 0) === 0) {
        await conn.execute(
          `INSERT INTO morning_institutes (name, address, is_active) VALUES (:name, :address, 1)`,
          { name: item.name, address: item.address },
          { autoCommit: true }
        );
        seededCount++;
      }
    }
    console.log(`  [seed] morning_institutes: ${seededCount} newly inserted (${MORNING_INSTITUTES_SEED.length} total checked)`);

    // 2. doctors table updates
    console.log('\n[2/4] Updating doctors table columns...');
    await ensureNullable(conn, 'DOCTORS', 'BMDC_REG_NO');
    await ensureColumn(conn, 'doctors', 'phone_number', 'VARCHAR2(30)');
    await ensureColumn(conn, 'doctors', 'dob_day_month', 'VARCHAR2(40)');
    await ensureColumn(conn, 'doctors', 'marriage_day_month', 'VARCHAR2(40)');
    await ensureColumn(conn, 'doctors', 'gender', 'VARCHAR2(20)');
    await ensureColumn(conn, 'doctors', 'religion', 'VARCHAR2(30)');
    await ensureColumn(conn, 'doctors', 'morning_institute', 'VARCHAR2(255)');
    await ensureColumn(conn, 'doctors', 'is_qualified', 'NUMBER(1) DEFAULT 1');
    await ensureColumn(conn, 'doctors', 'specialize_degrees', 'CLOB');
    await ensureColumn(conn, 'doctors', 'designation', 'VARCHAR2(150)');
    await ensureColumn(conn, 'doctors', 'doctor_class', 'VARCHAR2(1)');
    await ensureColumn(conn, 'doctors', 'rejection_comment', 'VARCHAR2(500)');

    await conn.execute(
      `UPDATE doctors SET phone_number = mobile WHERE phone_number IS NULL AND mobile IS NOT NULL`,
      {},
      { autoCommit: true }
    );
    await conn.execute(
      `UPDATE doctors SET is_qualified = 1 WHERE is_qualified IS NULL`,
      {},
      { autoCommit: true }
    );
    await conn.execute(
      `UPDATE doctors
       SET doctor_class = CASE UPPER(doctor_type)
         WHEN 'CATEGORY_A' THEN 'A'
         WHEN 'CORE' THEN 'A'
         WHEN 'CATEGORY_B' THEN 'B'
         WHEN 'CATEGORY_C' THEN 'C'
         WHEN 'NON_CORE' THEN 'B'
         ELSE 'B'
       END
       WHERE doctor_class IS NULL`,
      {},
      { autoCommit: true }
    );

    // 3. doctor_chambers / chambers table creation + columns + legacy backfill
    console.log('\n[3/4] Checking doctor_chambers table...');
    const chamberTableName = (await tableExists(conn, 'CHAMBERS')) && !(await tableExists(conn, 'DOCTOR_CHAMBERS'))
      ? 'chambers'
      : 'doctor_chambers';

    if (!(await tableExists(conn, chamberTableName))) {
      await conn.execute(`
        CREATE TABLE doctor_chambers (
          chamber_id NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
          doctor_id NUMBER NOT NULL REFERENCES doctors(doctor_id),
          chamber_type VARCHAR2(50),
          chamber_name VARCHAR2(255),
          chamber_address VARCHAR2(500) NOT NULL,
          chamber_phone VARCHAR2(30),
          work_location VARCHAR2(50),
          territory_id NUMBER REFERENCES territories(territory_id),
          visiting_shift VARCHAR2(20),
          visiting_days VARCHAR2(120),
          visiting_days_hours VARCHAR2(200),
          patients_per_day NUMBER,
          chamber_category VARCHAR2(1),
          target_brands_json CLOB,
          chamber_lat NUMBER,
          chamber_lng NUMBER,
          gps_location_name VARCHAR2(300),
          gps_accuracy NUMBER,
          gps_timestamp VARCHAR2(60),
          nameplate_photo_url VARCHAR2(500),
          visiting_card_photo_url VARCHAR2(500),
          notes VARCHAR2(500),
          status VARCHAR2(20) DEFAULT 'APPROVED' NOT NULL,
          rejection_comment VARCHAR2(500),
          created_by_mpo_id NUMBER,
          created_at TIMESTAMP(6) WITH TIME ZONE DEFAULT SYSTIMESTAMP,
          updated_at TIMESTAMP(6) WITH TIME ZONE DEFAULT SYSTIMESTAMP
        )
      `);
      console.log(`  [created] table ${chamberTableName}`);
    } else {
      console.log(`  [skip] table ${chamberTableName} already exists`);
      await ensureColumn(conn, chamberTableName, 'chamber_type', 'VARCHAR2(50)');
      await ensureColumn(conn, chamberTableName, 'chamber_name', 'VARCHAR2(255)');
      await ensureColumn(conn, chamberTableName, 'chamber_phone', 'VARCHAR2(30)');
      await ensureColumn(conn, chamberTableName, 'work_location', 'VARCHAR2(50)');
      await ensureColumn(conn, chamberTableName, 'territory_id', 'NUMBER REFERENCES territories(territory_id)');
      await ensureColumn(conn, chamberTableName, 'visiting_shift', 'VARCHAR2(20)');
      await ensureColumn(conn, chamberTableName, 'visiting_days', 'VARCHAR2(120)');
      await ensureColumn(conn, chamberTableName, 'visiting_days_hours', 'VARCHAR2(200)');
      await ensureColumn(conn, chamberTableName, 'patients_per_day', 'NUMBER');
      await ensureColumn(conn, chamberTableName, 'chamber_category', 'VARCHAR2(1)');
      await ensureColumn(conn, chamberTableName, 'target_brands_json', 'CLOB');
      await ensureColumn(conn, chamberTableName, 'chamber_lat', 'NUMBER');
      await ensureColumn(conn, chamberTableName, 'chamber_lng', 'NUMBER');
      await ensureColumn(conn, chamberTableName, 'gps_location_name', 'VARCHAR2(300)');
      await ensureColumn(conn, chamberTableName, 'gps_accuracy', 'NUMBER');
      await ensureColumn(conn, chamberTableName, 'gps_timestamp', 'VARCHAR2(60)');
      await ensureColumn(conn, chamberTableName, 'nameplate_photo_url', 'VARCHAR2(500)');
      await ensureColumn(conn, chamberTableName, 'visiting_card_photo_url', 'VARCHAR2(500)');
      await ensureColumn(conn, chamberTableName, 'notes', 'VARCHAR2(500)');
      await ensureColumn(conn, chamberTableName, 'status', "VARCHAR2(20) DEFAULT 'APPROVED'");
      await ensureColumn(conn, chamberTableName, 'rejection_comment', 'VARCHAR2(500)');
      await ensureColumn(conn, chamberTableName, 'created_by_mpo_id', 'NUMBER');
      await ensureColumn(conn, chamberTableName, 'updated_at', 'TIMESTAMP(6) WITH TIME ZONE DEFAULT SYSTIMESTAMP');
    }

    const backfillRes = await conn.execute(
      `INSERT INTO ${chamberTableName} (
         doctor_id, chamber_type, chamber_name, chamber_address, chamber_phone,
         work_location, territory_id, visiting_shift, visiting_days_hours,
         chamber_category, chamber_lat, chamber_lng, nameplate_photo_url,
         status, rejection_comment, created_by_mpo_id
       )
       SELECT d.doctor_id,
              'Base/Regular',
              d.hospital_name,
              d.chamber_address,
              COALESCE(d.phone_number, d.mobile),
              'Head Quarter',
              d.territory_id,
              'Evening',
              d.visiting_days_hours,
              COALESCE(d.doctor_class, 'B'),
              d.chamber_lat,
              d.chamber_lng,
              d.nameplate_image_url,
              CASE UPPER(d.approval_status)
                WHEN 'ACTIVE' THEN 'APPROVED'
                WHEN 'APPROVED' THEN 'APPROVED'
                WHEN 'REJECTED' THEN 'REJECTED'
                ELSE 'PENDING'
              END,
              COALESCE(d.rejection_comment, d.rejection_reason),
              d.created_by_mpo_id
       FROM doctors d
       WHERE NOT EXISTS (
         SELECT 1 FROM ${chamberTableName} dc WHERE dc.doctor_id = d.doctor_id
       )`,
      {},
      { autoCommit: true }
    );
    console.log(`  [backfill] ${chamberTableName}: ${backfillRes.rowsAffected || 0} legacy doctor chamber row(s) synced`);

    // 4. visit_logs table updates
    console.log('\n[4/4] Updating visit_logs table columns...');
    await ensureColumn(conn, 'visit_logs', 'chamber_id', 'NUMBER');
    await ensureColumn(conn, 'visit_logs', 'target_brands_json', 'CLOB');
    await ensureColumn(conn, 'visit_logs', 'promotional_items_json', 'CLOB');
    await ensureColumn(conn, 'visit_logs', 'gps_location_name', 'VARCHAR2(300)');
    await ensureColumn(conn, 'visit_logs', 'gps_accuracy', 'NUMBER');
    await ensureColumn(conn, 'visit_logs', 'gps_timestamp', 'VARCHAR2(60)');
    await ensureColumn(conn, 'visit_logs', 'prescription_photo_url', 'VARCHAR2(500)');

    console.log('\nSchema update completed successfully.');
  } catch (err) {
    console.error('Schema update failed:', err);
    process.exitCode = 1;
  } finally {
    await closeConnection(conn);
    await closePool();
  }
}

runSchemaUpdate();
