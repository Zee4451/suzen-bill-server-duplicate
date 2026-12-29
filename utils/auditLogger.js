import AuditLog from '../models/AuditLog.js';

export async function logAudit({
  user,
  action,
  entityType,
  entityId,
  entityLabel = '',
  summary,
  changes = null,
}) {
  try {
    await AuditLog.create({
      userId: user?._id || null,
      userName: user?.name || 'Admin',
      userEmail: user?.email || '',
      action,
      entityType,
      entityId: String(entityId),
      entityLabel,
      summary,
      changes,
    });
  } catch (err) {
    console.error('AuditLog write error:', err.message);
  }
}

export function diffObjects(before, after, fields) {
  const diff = {};
  for (const field of fields) {
    const prevVal = before?.[field];
    const nextVal = after?.[field];
    if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) {
      diff[field] = { from: prevVal, to: nextVal };
    }
  }
  return Object.keys(diff).length > 0 ? diff : null;
}
