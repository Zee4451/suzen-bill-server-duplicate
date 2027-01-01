/**
 * Safe backup validation and snapshot-rollback restore helpers.
 * Works on both standalone MongoDB (without replica sets) and Atlas clusters.
 */

export function validateBackupCollections(decrypted) {
  if (!decrypted || typeof decrypted !== 'object') {
    throw new Error('Decrypted backup payload is invalid');
  }
  const cols = decrypted.collections;
  if (!cols || typeof cols !== 'object' || Array.isArray(cols)) {
    throw new Error('Backup payload is missing collections object');
  }
  if (!Array.isArray(cols.invoices)) {
    throw new Error('Backup payload is missing required invoices array');
  }

  const knownKeys = [
    'settings',
    'customers',
    'suppliers',
    'products',
    'invoices',
    'purchases',
    'expenses',
    'payments',
    'stockValuations',
    'auditLogs',
    'receivablePayables',
  ];

  for (const key of knownKeys) {
    if (cols[key] === undefined) continue;
    if (!Array.isArray(cols[key])) {
      throw new Error(`Backup collection "${key}" must be an array`);
    }
    for (let i = 0; i < cols[key].length; i += 1) {
      const doc = cols[key][i];
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        throw new Error(`Backup collection "${key}" contains invalid item at index ${i}`);
      }
    }
  }

  return cols;
}

export async function executeSafeRestore(targets) {
  // targets: Array<{ name: string, Model: MongooseModel, docs: Array<object> }>
  const activeTargets = targets.filter((t) => Array.isArray(t.docs));
  const snapshots = new Map();

  // 1. Snapshot every target collection before any destructive write
  for (const target of activeTargets) {
    const existingDocs = await target.Model.find({}).lean();
    snapshots.set(target.name, existingDocs);
  }

  const modified = [];
  try {
    // 2. Replace collections sequentially (predictable rollback order)
    for (const target of activeTargets) {
      modified.push(target);
      await target.Model.deleteMany({});
      if (target.docs.length > 0) {
        await target.Model.insertMany(target.docs, { ordered: true });
      }
    }
  } catch (restoreErr) {
    // 3. Roll back every modified collection from snapshot
    const rollbackErrors = [];
    for (const target of modified.reverse()) {
      try {
        const prev = snapshots.get(target.name) || [];
        await target.Model.deleteMany({});
        if (prev.length > 0) {
          await target.Model.insertMany(prev, { ordered: false });
        }
      } catch (rbErr) {
        rollbackErrors.push(`${target.name}: ${rbErr.message}`);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new Error(
        `Restore failed (${restoreErr.message}) and rollback encountered errors: ${rollbackErrors.join('; ')}`
      );
    }
    throw new Error(
      `Restore aborted and rolled back safely to previous data: ${restoreErr.message}`
    );
  }
}
