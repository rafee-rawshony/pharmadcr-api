import express from 'express';
import { getConnection, closeConnection } from '../config/db.js';
import { authenticateToken } from '../middleware/authMiddleware.js';
import { QUALIFICATION_REFERENCE } from '../utils/doctorHelpers.js';

const router = express.Router();

export async function fetchReferenceData(connection) {
  const [institutesRes, territoriesRes, productsRes, promoRes] = await Promise.all([
    connection.execute(
      `SELECT institute_id, name, address, is_active
       FROM morning_institutes
       WHERE is_active = 1
       ORDER BY CASE WHEN UPPER(name) = 'N/A' THEN 0 ELSE 1 END, institute_id ASC, name ASC`
    ),
    connection.execute(
      `SELECT territory_id, sap_territory_code, territory_name, area_name, region_name
       FROM territories
       ORDER BY region_name ASC, area_name ASC, territory_name ASC`
    ),
    connection.execute(
      `SELECT product_id, sap_material_code, brand_name, generic_name,
              strength_dosage, therapeutic_class
       FROM products
       WHERE is_active = 1
       ORDER BY brand_name ASC`
    ),
    connection.execute(
      `SELECT gift_id, gift_id AS item_id, gift_code, gift_name, gift_name AS name,
              category, unit, is_active
       FROM promotional_items
       WHERE is_active = 1
       ORDER BY gift_id ASC`
    ),
  ]);

  return {
    morning_institutes: institutesRes.rows,
    territories: territoriesRes.rows,
    products: productsRes.rows,
    promotional_items: promoRes.rows,
    qualification_reference: QUALIFICATION_REFERENCE,
  };
}

// ============================================================================
// GET /api/v1/master/reference
// Returns morning_institutes ('N/A' first), territories, products,
// promotional_items, and qualification_reference for app & web forms
// ============================================================================
router.get('/reference', authenticateToken, async (req, res) => {
  let connection;
  try {
    connection = await getConnection();
    const referenceData = await fetchReferenceData(connection);

    res.json({
      success: true,
      data: referenceData,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to load reference data',
      error: error.message,
    });
  } finally {
    await closeConnection(connection);
  }
});

export default router;
