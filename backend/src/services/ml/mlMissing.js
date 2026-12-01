// Productos → Mercado Libre → "En la página y no en Mercado Libre".
//
// Lista los productos de la página que todavía no tienen una publicación vinculada (si tienen variantes:
// alguna variante sin vincular), y para cada uno las publicaciones sin vincular que pueden ser el mismo
// artículo con otro nombre:
//   - SKU igual, o el SKU del producto seguido de "-<algo>" (así arma el publicador el de cada color);
//   - título parecido (casi las mismas palabras);
//   - lo que encontró la IA (mlMatchAi.js), guardado en ml_product_notes.
// Nada se vincula solo: "Es esta" usa el vínculo de siempre (POST /api/ml/pools/:id/link). "No es" y
// "No va en Mercado Libre" quedan anotados en ml_product_notes para no volver a mostrarlos.
//
// No entran los productos que el admin despublicó a mano (hiddenByAdmin): esos no se venden.
const prisma = require("../../lib/prisma");
const { normalizeText } = require("../../utils/searchRelevance");
const { normSku } = require("./mlListings");

const MAX_CANDIDATES = 5;
const MAX_BY_TITLE = 3;
const MAX_AI_HINTS = 4;
const OPEN_STATUSES = new Set(["active", "paused", "under_review"]);

const toId = (v) => {
  const n = typeof v === "number" ? v : parseInt(v, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const fail = (error, status = 400) => ({ ok: false, error, status });
const unitKey = (productId, variantId) => `${productId}:${variantId ?? ""}`;

// Palabras para comparar títulos: las de 3 letras o más y todas las que tienen números ("A54", "5G",
// "20w", "6"), que en tecnología suelen ser el modelo, la potencia o la capacidad.
const hasDigit = (w) => /\d/.test(w);
function tokensOf(text) {
  return new Set(normalizeText(text).split(/\s+/).filter((w) => w.length >= 3 || (w && hasDigit(w))));
}

// Qué tan parecidos son dos títulos, de 0 a 1 (palabras en común sobre el total de los dos). Hacen falta
// al menos dos palabras en común, salvo que uno de los dos tenga una sola. Si los dos tienen números y
// no comparten ninguno, son otro modelo u otra medida ("Flip 6" y "Charge 5", "20W" y "25W"): 0.
function titleScore(a, b) {
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const w of a) if (b.has(w)) common++;
  if (common < Math.min(2, a.size, b.size)) return 0;
  const numsA = [...a].filter(hasDigit);
  const numsB = [...b].filter(hasDigit);
  if (numsA.length && numsB.length && !numsA.some((w) => b.has(w))) return 0;
  return (2 * common) / (a.size + b.size);
}

// SKU de la página contra SKU de la publicación.
function skuMatches(own, theirs) {
  const a = String(own || "").trim().toUpperCase();
  const b = String(theirs || "").trim().toUpperCase();
  if (a.length < 3 || !b) return false;
  return normSku(a) === normSku(b) || b.startsWith(`${a}-`);
}

function comboText(variant) {
  return Array.isArray(variant?.combination) ? variant.combination.map((c) => c?.value).filter(Boolean).join(" / ") : "";
}

function firstImage(images) {
  const url = Array.isArray(images) ? images.find((i) => typeof i === "string" && /^https:\/\//i.test(i)) : null;
  return url || null;
}

// Publicaciones sin vincular, agrupadas por pozo, y las unidades de la página que ya tienen vínculo.
async function openPools() {
  const [pools, listings] = await Promise.all([prisma.mlPool.findMany({}), prisma.mlListing.findMany({})]);
  const linkedKeys = new Set(pools.filter((p) => p.productId).map((p) => unitKey(p.productId, p.variantId)));
  const byPool = new Map();
  for (const l of listings) {
    if (!l.poolId || !OPEN_STATUSES.has(l.status)) continue;
    if (!byPool.has(l.poolId)) byPool.set(l.poolId, []);
    byPool.get(l.poolId).push(l);
  }
  const open = [];
  let newestAt = null; // la publicación sin vincular más nueva (para saber si la IA tiene algo nuevo que mirar)
  for (const p of pools) {
    if (p.productId) continue;
    const ls = byPool.get(p.id);
    if (!ls?.length) continue;
    for (const l of ls) if (l.createdAt && (!newestAt || new Date(l.createdAt) > newestAt)) newestAt = new Date(l.createdAt);
    open.push({
      id: p.id,
      listings: ls.map((l) => ({
        itemId: l.itemId, variationId: l.variationId || null, title: l.title, sku: l.sku,
        permalink: l.permalink, thumbnail: l.thumbnail, status: l.status, quantity: l.quantity,
      })),
      titles: [...new Set(ls.map((l) => l.title))],
      skus: [...new Set(ls.map((l) => l.sku).filter(Boolean))],
      tokens: tokensOf(ls.map((l) => l.title).join(" ")),
    });
  }
  return { open, linkedKeys, newestAt };
}

// Si el producto tiene variantes, cuál corresponde a la publicación: la única cuyos valores (el color,
// por ejemplo) aparecen todos en el título. Si no hay una sola, el admin la elige.
function guessVariant(variants, pool) {
  const hits = variants.filter((v) => {
    const words = tokensOf(comboText(v));
    return words.size > 0 && [...words].every((w) => pool.tokens.has(w));
  });
  return hits.length === 1 ? hits[0].id : null;
}

function candidatesFor(product, variants, note, open, linkedKeys = new Set()) {
  const free = variants.filter((v) => !linkedKeys.has(unitKey(product.id, v.id)));
  const dismissed = new Set(Array.isArray(note?.dismissed) ? note.dismissed : []);
  const ownSkus = [product.sku, ...variants.map((v) => v.sku)].filter(Boolean);
  const ownTokens = tokensOf(product.name);
  const aiHints = new Map((Array.isArray(note?.aiHints) ? note.aiHints : []).map((h) => [h?.poolId, h]));
  const found = [];
  for (const pool of open) {
    if (dismissed.has(pool.id)) continue;
    const bySku = pool.skus.some((s) => ownSkus.some((own) => skuMatches(own, s)));
    const ai = aiHints.get(pool.id);
    const score = titleScore(ownTokens, pool.tokens);
    let by = null;
    let rank = 0;
    if (bySku) { by = "sku"; rank = 3; }
    else if (ai) { by = "ia"; rank = ai.confidence === "alta" ? 2.5 : 1.5 + Math.min(score, 0.4); }
    else if (score >= 0.5) { by = "titulo"; rank = 1 + score; }
    if (!by) continue;
    found.push({
      poolId: pool.id, by, rank,
      confidence: ai?.confidence || null,
      reason: ai?.reason || null,
      listings: pool.listings,
      variantId: free.length ? guessVariant(free, pool) : null,
    });
  }
  found.sort((a, b) => b.rank - a.rank);
  const byTitle = found.filter((c) => c.by === "titulo").slice(0, MAX_BY_TITLE);
  return found.filter((c) => c.by !== "titulo" || byTitle.includes(c)).slice(0, MAX_CANDIDATES).map(({ rank, ...c }) => c);
}

const PRODUCT_SELECT = {
  id: true, name: true, sku: true, description: true, images: true, active: true, visibility: true,
  stock: true, stockUnlimited: true,
  variants: { select: { id: true, sku: true, stock: true, stockUnlimited: true, combination: true, active: true } },
};

async function loadProducts() {
  return prisma.product.findMany({ where: { hiddenByAdmin: false }, select: PRODUCT_SELECT });
}

// La fila de un producto para la lista (o null si todas sus unidades ya tienen publicación vinculada).
function missingEntry(p, note, open, linkedKeys) {
  const variants = (p.variants || []).filter((v) => v.active !== false);
  const units = variants.length ? variants.map((v) => unitKey(p.id, v.id)) : [unitKey(p.id, null)];
  const linked = units.filter((k) => linkedKeys.has(k)).length;
  if (linked === units.length) return null;
  const qty = variants.length ? variants.reduce((s, v) => s + (v.stock || 0), 0) : p.stock;
  const unlimited = variants.length ? variants.some((v) => v.stockUnlimited) : !!p.stockUnlimited;
  return {
    productId: p.id, name: p.name, sku: p.sku || null, image: firstImage(p.images),
    active: p.active !== false, visibility: p.visibility || "AMBOS", qty, stockUnlimited: unlimited,
    variants: variants.map((v) => ({
      id: v.id, name: comboText(v) || `Variante #${v.id}`, sku: v.sku || null, qty: v.stock, stockUnlimited: !!v.stockUnlimited,
      linked: linkedKeys.has(unitKey(p.id, v.id)),
    })),
    linkedUnits: linked, totalUnits: units.length,
    candidates: candidatesFor(p, variants, note, open, linkedKeys),
    aiCheckedAt: note?.aiCheckedAt || null,
  };
}

/**
 * Un solo producto, para "Publicar en Mercado Libre" desde la ficha recién creada o el listado de
 * productos (01/12/2026, pedido del dueño: crearlo una vez y publicarlo en la web y en Mercado Libre; si ya
 * está en Mercado Libre, vincularlo en vez de publicar otro). Incluye los ocultos en la página: un producto
 * solo para Mercado Libre se crea oculto. Devuelve { ok, product } (la misma fila de listMissing, con sus
 * candidatos) o { ok, onMl: true } si todas sus unidades ya tienen publicación vinculada.
 */
async function missingOne(productId) {
  const id = typeof productId === "number" ? productId : parseInt(productId, 10);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, error: "Producto inválido" };
  const p = await prisma.product.findUnique({ where: { id }, select: PRODUCT_SELECT });
  if (!p) return { ok: false, error: "No existe ese producto", status: 404 };
  const [note, { open, linkedKeys }] = await Promise.all([prisma.mlProductNote.findFirst({ where: { productId: id } }), openPools()]);
  const entry = missingEntry(p, note, open, linkedKeys);
  if (!entry) return { ok: true, onMl: true, name: p.name };
  return { ok: true, product: { ...entry, skipped: !!note?.skip } };
}

/**
 * Los productos de la página sin vincular (o con alguna variante sin vincular), con sus candidatos.
 * Primero los que tienen un candidato (hay que decidir), después los de más stock.
 */
async function listMissing() {
  const [products, notes, { open, linkedKeys }] = await Promise.all([loadProducts(), prisma.mlProductNote.findMany({}), openPools()]);
  const noteBy = new Map(notes.map((n) => [n.productId, n]));
  const missing = [];
  const skipped = [];
  let onMl = 0;
  // Antes la fila se armaba acá; ahora la arma missingEntry (la usa también missingOne).
  for (const p of products) {
    const note = noteBy.get(p.id);
    const entry = missingEntry(p, note, open, linkedKeys);
    if (!entry) { onMl++; continue; }
    if (note?.skip) { skipped.push({ productId: p.id, name: p.name, skipBy: note.skipBy || null }); continue; }
    missing.push(entry);
  }
  const stockOf = (m) => (m.stockUnlimited ? Infinity : m.qty);
  missing.sort((a, b) => (b.candidates.length > 0) - (a.candidates.length > 0) || stockOf(b) - stockOf(a) || a.name.localeCompare(b.name, "es"));
  skipped.sort((a, b) => a.name.localeCompare(b.name, "es"));
  return { products: missing, skipped, onMl, openListings: open.length };
}

// Texto corto de la descripción para la IA: sin HTML, sin espacios de más.
function snippet(html, max = 160) {
  const text = String(html || "").replace(/<[^>]*>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Lo que necesita la búsqueda con IA: los productos sin candidato por SKU ni por título que la IA
 * todavía no revisó, o que revisó antes de que apareciera alguna de las publicaciones sin vincular (con
 * force, todos los que no tienen candidato), y las publicaciones sin vincular.
 */
async function forAiSearch({ force = false, limit = 300 } = {}) {
  const [products, notes, { open, linkedKeys, newestAt }] = await Promise.all([loadProducts(), prisma.mlProductNote.findMany({}), openPools()]);
  const noteBy = new Map(notes.map((n) => [n.productId, n]));
  const pending = [];
  for (const p of products) {
    const variants = (p.variants || []).filter((v) => v.active !== false);
    const units = variants.length ? variants.map((v) => unitKey(p.id, v.id)) : [unitKey(p.id, null)];
    if (units.every((k) => linkedKeys.has(k))) continue;
    const note = noteBy.get(p.id);
    if (note?.skip) continue;
    const withoutAi = note ? { ...note, aiHints: null } : null;
    if (candidatesFor(p, variants, withoutAi, open, linkedKeys).length) continue;
    const checked = note?.aiCheckedAt && (!newestAt || new Date(note.aiCheckedAt) >= newestAt);
    if (checked && !force) continue;
    pending.push({
      productId: p.id, name: p.name, sku: p.sku || null,
      variants: variants.map(comboText).filter(Boolean),
      description: snippet(p.description),
      dismissed: Array.isArray(note?.dismissed) ? note.dismissed : [],
    });
  }
  return { products: pending.slice(0, limit), remaining: Math.max(0, pending.length - limit), open };
}

// Guarda lo que encontró la IA para un producto (reemplaza lo anterior).
async function saveAiHints(productId, hints, now = new Date()) {
  const clean = hints.slice(0, MAX_AI_HINTS);
  await prisma.mlProductNote.upsert({
    where:  { productId },
    update: { aiHints: clean, aiCheckedAt: now },
    create: { productId, aiHints: clean, aiCheckedAt: now, dismissed: [] },
  });
}

// ─── Decisiones del admin ───────────────────────────────────────────────────

async function setSkip(productIdRaw, skip, actor) {
  const productId = toId(productIdRaw);
  if (!productId) return fail("Producto inválido");
  if (!(await prisma.product.findUnique({ where: { id: productId } }))) return fail("No existe ese producto", 404);
  const data = { skip: !!skip, skipBy: skip && actor ? String(actor).slice(0, 120) : null };
  await prisma.mlProductNote.upsert({ where: { productId }, update: data, create: { productId, ...data, dismissed: [] } });
  return { ok: true, skip: !!skip };
}

async function dismiss(productIdRaw, poolIdRaw) {
  const productId = toId(productIdRaw);
  const poolId = toId(poolIdRaw);
  if (!productId || !poolId) return fail("Datos inválidos");
  if (!(await prisma.product.findUnique({ where: { id: productId } }))) return fail("No existe ese producto", 404);
  if (!(await prisma.mlPool.findUnique({ where: { id: poolId } }))) return fail("No existe esa publicación", 404);
  const note = await prisma.mlProductNote.findUnique({ where: { productId } });
  const dismissed = [...new Set([...(Array.isArray(note?.dismissed) ? note.dismissed : []), poolId])];
  const aiHints = (Array.isArray(note?.aiHints) ? note.aiHints : []).filter((h) => h?.poolId !== poolId);
  await prisma.mlProductNote.upsert({
    where:  { productId },
    update: { dismissed, aiHints },
    create: { productId, dismissed, aiHints },
  });
  return { ok: true };
}

module.exports = { listMissing, missingOne, forAiSearch, saveAiHints, setSkip, dismiss, titleScore, tokensOf, skuMatches, guessVariant };
