export const DEFAULT_UNITS = ['LTR', 'KG', 'DRUM', 'NOS', 'CARBOY', 'BAG', 'CAN', 'PCS', 'MT'];

export function normalizeUnit(unit, fallback = 'LTR') {
  const clean = String(unit || '').trim().toUpperCase();
  return clean || fallback;
}

/**
 * Given a product (with `.unit` and `.unitConversions = [{ unit, factorToBase }]`),
 * returns how many base units 1 `fromUnit` equals, or null if no conversion is defined.
 * E.g. base unit LTR, conversion { unit: 'DRUM', factorToBase: 220 } ->
 *   getFactorToBase('DRUM', product) === 220
 *   getFactorToBase('LTR', product) === 1
 */
export function getFactorToBase(fromUnit, product) {
  if (!product) return 1;
  const target = normalizeUnit(fromUnit, normalizeUnit(product.unit));
  const base = normalizeUnit(product.unit);
  if (target === base) return 1;

  const conversions = Array.isArray(product.unitConversions) ? product.unitConversions : [];
  const match = conversions.find(
    (c) => normalizeUnit(c.unit, '') === target && Number(c.factorToBase) > 0
  );
  return match ? Number(match.factorToBase) : null;
}

/**
 * Converts a quantity in `itemUnit` into the product's base `unit`.
 * If no conversion is defined for that unit, returns the raw quantity unchanged.
 */
export function convertToBaseQty(quantity, itemUnit, product) {
  const qty = Number(quantity) || 0;
  if (!product) return qty;
  const factor = getFactorToBase(itemUnit, product);
  return factor ? qty * factor : qty;
}

/**
 * Computes suggested selling rate when switching unit on a product
 * if no explicit customer-specific rate exists for that unit.
 */
export function convertRateForUnit(baseRate, targetUnit, product) {
  const rate = Number(baseRate) || 0;
  if (!product || rate <= 0) return rate;
  const factor = getFactorToBase(targetUnit, product);
  if (!factor) return rate;
  return Math.round((rate * factor + Number.EPSILON) * 100) / 100;
}

export function formatItemUnitCount(item) {
  const count = Number(item?.unitCount);
  if (!Number.isFinite(count) || count <= 0) return '';
  const rounded = Number.isInteger(count) ? String(count) : String(Math.round((count + Number.EPSILON) * 100) / 100);
  const packUnit = normalizeUnit(item?.packUnit, '');
  return packUnit ? `${rounded} ${packUnit}` : rounded;
}
