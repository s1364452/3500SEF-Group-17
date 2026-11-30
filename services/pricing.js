// Demonstration pricing engine. All amounts are computed in integer cents so that
// line items always add up exactly to the total. Rates live in the database
// (delivery_zones + pricing_settings) and can be edited by Finance staff.

const toCents = (n) => Math.round(Number(n) * 100);
const fromCents = (c) => Math.round(c) / 100;

export async function loadPricing(conn) {
  const [zones] = await conn.query('SELECT * FROM delivery_zones ORDER BY id');
  const [settings] = await conn.query('SELECT setting_key, value FROM pricing_settings');
  const s = Object.fromEntries(settings.map((r) => [r.setting_key, Number(r.value)]));
  return { zones, settings: s };
}

/** Chargeable weight = max(actual, volumetric), rounded UP to the next 0.5 kg. */
export function chargeableWeight(pkg, divisor) {
  const volumetric = (Number(pkg.length_cm) * Number(pkg.width_cm) * Number(pkg.height_cm)) / divisor;
  const w = Math.max(Number(pkg.weight_kg), volumetric);
  return { volumetric: Math.round(volumetric * 100) / 100, chargeable: Math.ceil(w * 2) / 2 };
}

/**
 * Pure calculation — no DB access — so it can be unit tested.
 * order: { pickup_zone_id, delivery_zone_id, service_level }
 * packages: [{ tracking_number?, description, weight_kg, length_cm, width_cm, height_cm, declared_value, is_fragile }]
 */
export function calculateCharges(order, packages, pricing) {
  const { zones, settings } = pricing;
  const zone = zones.find((z) => z.id === Number(order.delivery_zone_id));
  if (!zone) throw new Error('Unknown delivery zone');
  const crossZone = Number(order.pickup_zone_id) !== Number(order.delivery_zone_id);
  const items = [];
  let deliveryCents = 0;

  packages.forEach((p, i) => {
    const ref = p.tracking_number || `Package ${i + 1}`;
    const { chargeable } = chargeableWeight(p, settings.volumetric_divisor || 5000);
    const extraKg = Math.max(0, chargeable - 1);
    const lineCents = toCents(zone.base_fee) + Math.round(toCents(zone.per_kg_fee) * extraKg);
    deliveryCents += lineCents;
    items.push({
      item_type: 'DELIVERY',
      description: `${ref} — ${zone.name} delivery, ${chargeable.toFixed(1)} kg chargeable (base HK$${Number(zone.base_fee).toFixed(2)} incl. 1 kg + HK$${Number(zone.per_kg_fee).toFixed(2)}/kg × ${extraKg.toFixed(1)} kg)`,
      quantity: 1,
      unit_cents: lineCents,
    });
    if (p.is_fragile) {
      items.push({ item_type: 'FRAGILE', description: `${ref} — fragile handling`, quantity: 1, unit_cents: toCents(settings.fragile_fee) });
    }
    const declared = toCents(p.declared_value || 0);
    if (declared > 0) {
      const ins = Math.round(declared * (settings.insurance_rate || 0));
      if (ins > 0) items.push({ item_type: 'INSURANCE', description: `${ref} — insurance (${((settings.insurance_rate || 0) * 100).toFixed(1)}% of HK$${fromCents(declared).toFixed(2)})`, quantity: 1, unit_cents: ins });
    }
  });

  if (crossZone) {
    items.push({ item_type: 'CROSS_ZONE', description: 'Cross-zone handling fee', quantity: packages.length, unit_cents: toCents(settings.cross_zone_fee) });
  }
  if (order.service_level === 'express') {
    const pct = settings.express_multiplier || 0;
    items.push({ item_type: 'EXPRESS', description: `Express service surcharge (+${(pct * 100).toFixed(0)}% of delivery charges)`, quantity: 1, unit_cents: Math.round(deliveryCents * pct) });
  }

  const subtotalCents = items.reduce((sum, it) => sum + it.unit_cents * it.quantity, 0);
  const fuelCents = Math.round(subtotalCents * (settings.fuel_surcharge_rate || 0));
  items.push({ item_type: 'FUEL', description: `Fuel surcharge (${((settings.fuel_surcharge_rate || 0) * 100).toFixed(1)}% of subtotal)`, quantity: 1, unit_cents: fuelCents });

  const lines = items.map((it, idx) => ({
    line_no: idx + 1,
    item_type: it.item_type,
    description: it.description,
    quantity: it.quantity,
    unit_price: fromCents(it.unit_cents),
    amount: fromCents(it.unit_cents * it.quantity),
  }));
  const deliveryOnly = lines.filter((l) => l.item_type === 'DELIVERY').reduce((s, l) => s + toCents(l.amount), 0);
  const totalCents = subtotalCents + fuelCents;
  return {
    items: lines,
    subtotal: fromCents(deliveryOnly),
    surcharges: fromCents(totalCents - deliveryOnly),
    total: fromCents(totalCents),
    cross_zone: crossZone,
  };
}
