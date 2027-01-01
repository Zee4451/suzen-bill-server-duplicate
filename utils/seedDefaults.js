import bcrypt from 'bcryptjs';
import User from '../models/User.js';
import Settings from '../models/Settings.js';
import Invoice from '../models/Invoice.js';

export async function seedDefaults() {
  // 0. Drop legacy unique index on (financialYear, serialNumber) if present so repeated serials are allowed
  try {
    const indexes = await Invoice.collection.indexes();
    const legacyUniqueSerialIdx = indexes.find(
      (idx) =>
        idx.unique &&
        idx.key &&
        idx.key.financialYear === 1 &&
        idx.key.serialNumber === 1
    );
    if (legacyUniqueSerialIdx) {
      await Invoice.collection.dropIndex(legacyUniqueSerialIdx.name);
      await Invoice.syncIndexes();
      console.log(`Dropped unique invoice serial index (${legacyUniqueSerialIdx.name})`);
    }
  } catch (err) {
    if (err?.codeName !== 'NamespaceNotFound') {
      console.warn('Could not inspect/sync Invoice indexes:', err.message);
    }
  }

  // 1. Ensure default Settings document exists
  const existingSettings = await Settings.findOne({ key: 'company_settings' });
  if (!existingSettings) {
    await Settings.create({ key: 'company_settings' });
    console.log('Seeded default Suzen Chemicals & Surfocants settings');
  }

  // 2. Ensure at least one Admin user exists
  const userCount = await User.countDocuments();
  if (userCount === 0 && process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const email = process.env.ADMIN_EMAIL.toLowerCase().trim();
    const password = process.env.ADMIN_PASSWORD;
    const passwordHash = await bcrypt.hash(password, 12);

    await User.create({
      name: 'Suzen Admin',
      email,
      passwordHash,
      role: 'admin',
    });
    console.log(`Seeded default admin user: ${email}`);
  }

  // 3. Ensure at least one Super Admin user exists if configured via env
  const superAdminCount = await User.countDocuments({ role: 'super_admin' });
  if (
    superAdminCount === 0 &&
    process.env.SUPER_ADMIN_EMAIL &&
    process.env.SUPER_ADMIN_PASSWORD
  ) {
    const saEmail = process.env.SUPER_ADMIN_EMAIL.toLowerCase().trim();
    const existingByEmail = await User.findOne({ email: saEmail });
    if (existingByEmail) {
      existingByEmail.role = 'super_admin';
      await existingByEmail.save();
    } else {
      const passwordHash = await bcrypt.hash(process.env.SUPER_ADMIN_PASSWORD, 12);
      await User.create({
        name: 'Suzen Super Admin',
        email: saEmail,
        passwordHash,
        role: 'super_admin',
      });
    }
    console.log(`Ensured super_admin user: ${saEmail}`);
  }
}
