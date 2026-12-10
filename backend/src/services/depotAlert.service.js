// "Se terminó lo del depósito" por el WhatsApp de avisos (10/12/2026). Pedido del dueño: de los productos que
// "se consiguen del proveedor" (∞ que cuenta lo del depósito, utils/depotStock.js), "una vez que nuestro stock de
// depósito se termine estaría bueno que nos llegue un WhatsApp, a mí y a mis papás, así estamos atentos de comprar
// más". Va a los números de la tienda de Emails y WhatsApp → WhatsApp (los mismos de los pedidos nuevos), con su
// casilla para apagarlo.
//
// Cada minuto (cron) mira esos productos. Se avisa cuando uno que tenía algo en el depósito (la vuelta anterior)
// quedó en 0 o menos: cargar un producto nuevo con 0 no avisa, y el mismo producto no avisa otra vez hasta que
// vuelva a tener (se cargó una compra o se contó). Lo que se termina junto sale en un solo WhatsApp, como mucho
// uno cada 5 minutos (la eSIM ya se desvinculó una vez por mandar mucho). Lo que espera su turno queda en la base
// con lo demás (site_config, clave depotOutAlert): un reinicio no lo pierde.
const prisma = require("../lib/prisma");

const KEY = "depotOutAlert";
const GAP_MS = 5 * 60 * 1000;
const MAX_LINES = 10;

const keyOf = (u) => (u.variantId ? `v${u.variantId}` : `p${u.productId}`);

/** Los que se consiguen del proveedor, con lo que hay en el depósito: [{ key, productId, variantId, name, supplier, qty }]. */
async function countedUnits(db = prisma) {
  const counted = { stockUnlimited: true, depotBuffer: { not: null } };
  const products = await db.product.findMany({ where: counted, select: { id: true, name: true, stock: true, supplier: { select: { name: true } } } });
  const variants = await db.productVariant.findMany({
    where: { ...counted, active: true },
    select: { id: true, productId: true, stock: true, combination: true, supplier: { select: { name: true } } },
  });
  // Un producto con variantes cuenta en cada variante, no en el producto.
  const ids = products.map((p) => p.id);
  const withVariants = new Set(ids.length
    ? (await db.productVariant.findMany({ where: { productId: { in: ids }, active: true }, select: { productId: true } })).map((v) => v.productId)
    : []);
  const parentIds = [...new Set(variants.map((v) => v.productId))];
  const parents = new Map(parentIds.length
    ? (await db.product.findMany({ where: { id: { in: parentIds } }, select: { id: true, name: true, supplier: { select: { name: true } } } })).map((p) => [p.id, p])
    : []);
  const out = [];
  for (const p of products) {
    if (withVariants.has(p.id)) continue;
    out.push({ key: keyOf({ productId: p.id }), productId: p.id, variantId: null, name: p.name, supplier: p.supplier?.name || null, qty: p.stock });
  }
  for (const v of variants) {
    const parent = parents.get(v.productId);
    if (!parent) continue;
    const combo = Array.isArray(v.combination) ? v.combination.map((c) => c?.value).filter(Boolean).join(" / ") : "";
    out.push({
      key: keyOf({ productId: v.productId, variantId: v.id }), productId: v.productId, variantId: v.id,
      name: combo ? `${parent.name} — ${combo}` : parent.name, supplier: v.supplier?.name || parent.supplier?.name || null, qty: v.stock,
    });
  }
  return out;
}

/** El WhatsApp con lo que se terminó. */
function depotOutText(items, { frontendUrl }) {
  const head = items.length === 1
    ? "Se terminó el stock del depósito de un producto que se consigue del proveedor (se sigue vendiendo):"
    : `Se terminó el stock del depósito de ${items.length} productos que se consiguen del proveedor (se siguen vendiendo):`;
  const lines = items.slice(0, MAX_LINES).map((i) => `- ${i.name}${i.supplier ? ` · proveedor: ${i.supplier}` : ""}${i.qty < 0 ? ` · vendidos sin tener: ${-i.qty}` : ""}`);
  if (items.length > MAX_LINES) lines.push(`y ${items.length - MAX_LINES} más`);
  return [head, ...lines, "Hay que comprar más.", `Ver: ${frontendUrl}/admin/productos`].join("\n");
}

async function loadState(db) {
  const row = await db.siteConfig.findUnique({ where: { key: KEY } });
  let v = null;
  try { v = row ? JSON.parse(row.value) : null; } catch (err) {
    // Dañado: se vuelve a aprender (no avisa nada viejo), y queda en el log
    console.error(`[depósito] El estado del aviso (${KEY}) estaba dañado, se vuelve a empezar:`, err.message);
    v = null;
  }
  return {
    above: Array.isArray(v?.above) ? v.above.map(String) : null, // null = nunca se miró: la primera vuelta solo aprende
    pending: Array.isArray(v?.pending) ? v.pending.filter((x) => x && typeof x === "object" && x.key).slice(-100) : [],
    lastAt: Number(v?.lastAt) || 0,
  };
}
async function saveState(db, state) {
  const value = JSON.stringify(state);
  await db.siteConfig.upsert({ where: { key: KEY }, update: { value }, create: { key: KEY, value } });
}

// A los números de la tienda. Si el envío falla queda en Emails → Historial (sendWhatsapp lo anota) y en el log.
async function notifyWhatsapp(items) {
  const wa = require("./whatsapp.service");
  if (!wa.whatsappConfigured()) return;
  const s = await wa.getWhatsappSettings();
  if (!s.depotOut || s.adminNumbers.length === 0) return;
  const text = depotOutText(items, { frontendUrl: process.env.FRONTEND_URL || "http://localhost:3000" });
  for (const to of s.adminNumbers) {
    const r = await wa.sendWhatsapp({ to, text, kind: "Se terminó el stock del depósito (aviso a la tienda)" });
    if (!r.ok) console.error(`[WHATSAPP] Stock del depósito → ${to}: ${r.motivo}`);
  }
}

let running = false;

/** Una vuelta (cada minuto, desde el cron). ctx: { now, notify, db } para los tests. → { sent: [...] | null } */
async function tick(ctx = {}) {
  if (running) return { sent: null };
  running = true;
  const db = ctx.db || prisma;
  const now = (ctx.now ? ctx.now() : new Date()).getTime();
  try {
    const units = await countedUnits(db);
    const state = await loadState(db);
    const byKey = new Map(units.map((u) => [u.key, u]));
    const wasAbove = new Set(state.above || []);
    const ranOut = state.above ? units.filter((u) => u.qty <= 0 && wasAbove.has(u.key)) : [];
    // Lo que esperaba su turno y volvió a tener (se cargó una compra en el medio) ya no se avisa.
    const pending = [...state.pending.filter((p) => byKey.has(p.key) && byKey.get(p.key).qty <= 0), ...ranOut]
      .filter((p, i, all) => all.findIndex((x) => x.key === p.key) === i)
      .map((p) => ({ ...p, qty: byKey.get(p.key)?.qty ?? p.qty }));
    const next = { above: units.filter((u) => u.qty > 0).map((u) => u.key), pending, lastAt: state.lastAt };
    let sent = null;
    if (pending.length && now - state.lastAt >= GAP_MS) {
      sent = pending;
      next.pending = [];
      next.lastAt = now;
    }
    await saveState(db, next);
    if (sent) {
      // No frena la vuelta: lo que falla queda en el log y en el historial de WhatsApp.
      Promise.resolve().then(() => (ctx.notify || notifyWhatsapp)(sent))
        .catch((err) => console.error("[depósito] aviso por WhatsApp:", err.message));
    }
    return { sent };
  } finally {
    running = false;
  }
}

module.exports = { tick, countedUnits, depotOutText, KEY };
