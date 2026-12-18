import { getConnection, closeConnection } from '../config/db.js';

// Standardized Pharma DCR audit action constants
export const AUDIT_ACTIONS = {
  CALL_PLAN_ASSIGNED: 'CALL_PLAN_ASSIGNED',
  DOCTOR_CALL: 'DOCTOR_CALL',
  PRESCRIPTION_SUBMITTED: 'PRESCRIPTION_SUBMITTED',
  NEW_DOCTOR_REQUEST: 'NEW_DOCTOR_REQUEST',
  NEW_CHAMBER_REQUEST: 'NEW_CHAMBER_REQUEST',
  DOCTOR_VERIFIED: 'DOCTOR_VERIFIED',
  CHAMBER_VERIFIED: 'CHAMBER_VERIFIED',
  STOCK_ALLOCATED: 'STOCK_ALLOCATED',
  TERRITORY_CREATED: 'TERRITORY_CREATED',
  TERRITORY_UPDATED: 'TERRITORY_UPDATED',
  USER_CREATED: 'USER_CREATED',
  USER_UPDATED: 'USER_UPDATED',
  PRODUCT_ADDED: 'PRODUCT_ADDED',
  PRODUCT_UPDATED: 'PRODUCT_UPDATED',
  PROMOTIONAL_ITEM_ADDED: 'PROMOTIONAL_ITEM_ADDED',
  PROMOTIONAL_ITEM_UPDATED: 'PROMOTIONAL_ITEM_UPDATED',
  MPO_TERRITORY_UPDATED: 'MPO_TERRITORY_UPDATED',
};

// Detect whether request originated from WEB or APP
export function detectSourcePlatform(req, fallback = 'WEB') {
  const raw =
    req?.body?.client_type ||
    req?.headers?.['x-client-type'] ||
    req?.query?.client_type ||
    fallback;
  const normalized = String(raw || fallback).trim().toUpperCase();
  return normalized === 'APP' ? 'APP' : 'WEB';
}

// Insert an audit log record into Oracle activity_logs table
export async function logActivity({
  conn = null,
  actorId = null,
  actorRole = null,
  sourcePlatform = 'WEB',
  actionType,
  entityType = null,
  entityId = null,
  territoryId = null,
  description,
}) {
  let localConn = null;
  const activeConn = conn || (localConn = await getConnection());

  try {
    await activeConn.execute(
      `INSERT INTO activity_logs (
         actor_id,
         actor_role,
         source_platform,
         action_type,
         entity_type,
         entity_id,
         territory_id,
         description
       ) VALUES (
         :actorId,
         :actorRole,
         :sourcePlatform,
         :actionType,
         :entityType,
         :entityId,
         :territoryId,
         :description
       )`,
      {
        actorId: actorId ?? null,
        actorRole: actorRole ? String(actorRole).toUpperCase() : null,
        sourcePlatform: String(sourcePlatform || 'WEB').toUpperCase(),
        actionType: String(actionType).toUpperCase(),
        entityType: entityType ? String(entityType).toUpperCase() : null,
        entityId: entityId !== undefined && entityId !== null ? Number(entityId) : null,
        territoryId: territoryId !== undefined && territoryId !== null ? Number(territoryId) : null,
        description: String(description || '').slice(0, 490),
      },
      { autoCommit: !conn }
    );
  } catch (err) {
    console.error('Activity log insert warning:', err.message);
  } finally {
    if (localConn) {
      await closeConnection(localConn);
    }
  }
}
