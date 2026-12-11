// «Publicar de nuevo» una publicación que Mercado Libre cerró (11/12/2026). Pedido del dueño: Mercado Libre
// finalizó «Pack X20 Cables Usb 3 En 1» por propiedad intelectual (decía Samsung en el título, la descripción y
// una foto) y no hay botón para republicarla: una publicación cerrada por una infracción no se reactiva, hay que
// crear otra.
//
// relistDraft(poolId): lee la publicación cerrada (título, descripción, fotos, características, precio) para que el
// panel la muestre y se corrija lo que hizo falta (las marcas las marca el panel: utils/mlBrands.js). No toca nada.
// relist(poolId, payload): crea la publicación nueva con la misma categoría, tipo, características y fotos elegidas
// (las mismas fotos de Mercado Libre, por su id), con el título, la descripción y la marca corregidos. Primero la
// prueba con /items/validate. Si la cerrada estaba vinculada con un producto de la web, la nueva queda vinculada
// con el mismo (y compartiendo stock si la otra compartía) y la cerrada se desvincula.
//
// No se republica: una que sigue activa, pausada o en revisión; una con colores adentro (modelo viejo, por ahora a
// mano); una que ya se publicó de nuevo desde acá y esa nueva sigue viva (queda anotado en la bitácora de la
// cerrada: REPUBLICADA, con el número de la nueva; la bitácora se guarda 90 días); ni si ya hay otra publicación viva con el mismo SKU (sería un
// duplicado: ya la publicaron de nuevo a mano).
const prisma = require("../../lib/prisma");
const api = require("./mlApi");
const rules = require("./mlPublishRules");
const { session, validateListing, safePermalink } = require("./mlPublish");
const { getAccessToken } = require("./mlAuth");
const { makeCtx, brake } = require("./mlSync");
const { saveItem, skuOf } = require("./mlListings");
const mlPools = require("./mlPools");

const fail = (error, status = 400, extra = {}) => ({ ok: false, error, status, ...extra });
const toId = (v) => {
  const n = typeof v === "number" ? v : parseInt(v, 10);
  return Number.isInteger(n) && n > 0 && String(v).trim() === String(n) ? n : null;
};
const clip = (v) => String(v ?? "").slice(0, 300);
const LIVE = new Set(["active", "paused", "under_review"]);
const PICTURE_ID = /^[\w-]{1,80}$/;

// La publicación cerrada del pozo, leída de Mercado Libre, con lo que hace falta para publicarla de nuevo.
async function loadClosed(poolId, ctx) {
  const id = toId(poolId);
  if (!id) return fail("Publicación inválida");
  const pool = await prisma.mlPool.findUnique({ where: { id } });
  if (!pool) return fail("No existe esa publicación", 404);
  const listings = await prisma.mlListing.findMany({ where: { poolId: id } });
  if (!listings.length) return fail("Esta publicación ya no está en la lista: tocá «Traer publicaciones»");
  // Lo que vale es el estado en Mercado Libre (abajo): la lista puede estar atrasada.
  if (listings.some((l) => l.variationId)) return fail("Tiene los colores adentro (modelo viejo de Mercado Libre): por ahora hay que publicarla a mano en Mercado Libre", 409);
  const main = listings.find((l) => l.status !== "active" && l.status !== "paused") || listings[0];

  const s = await session(ctx);
  if (!s.ok) return s;
  const r = await api.getItem(s.token, main.itemId, { fetchImpl: ctx.fetchImpl });
  if (!r.ok) {
    if (r.kind === "rate_limit") await brake(ctx, r.retryAfterMs);
    return fail(`No se pudo leer la publicación en Mercado Libre: ${r.message}`, 502);
  }
  const item = r.data || {};
  if (String(item.seller_id) !== String(s.account.mlUserId)) return fail("Esa publicación no es de la cuenta de la tienda", 403);
  if (LIVE.has(item.status)) {
    return fail(item.status === "under_review"
      ? "Mercado Libre la está revisando: esperá a que termine (puede volver sola)"
      : "En Mercado Libre sigue activa o pausada: tocá «Traer publicaciones»", 409);
  }
  if (Array.isArray(item.variations) && item.variations.length) return fail("Tiene los colores adentro (modelo viejo de Mercado Libre): por ahora hay que publicarla a mano en Mercado Libre", 409);
  // ¿Ya se publicó de nuevo desde acá? (sin SKU, la búsqueda por SKU no la encuentra)
  const prev = await prisma.mlCycle.findFirst({ where: { poolId: id, kind: "REPUBLICADA" }, orderBy: { createdAt: "desc" } });
  if (prev?.result && api.isId("item", prev.result)) {
    const o = await api.getItem(s.token, prev.result, { fetchImpl: ctx.fetchImpl });
    if (!o.ok && o.kind !== "not_found") return fail(`Ya se publicó de nuevo como ${prev.result} y no se pudo comprobar cómo está: probá en un rato.`, 503);
    if (o.ok && LIVE.has(o.data?.status)) return fail(`Ya se publicó de nuevo como ${prev.result} (en Mercado Libre está ${o.data.status === "paused" ? "pausada" : o.data.status === "under_review" ? "en revisión" : "activa"}).`, 409);
  }
  return { ok: true, pool, main, item, s };
}

// Las características que se copian, con su valor para mostrar. Las que no traen valor no van.
function copiedAttributes(item) {
  const out = [];
  for (const a of Array.isArray(item.attributes) ? item.attributes : []) {
    if (!a || typeof a.id !== "string" || !/^[A-Z][A-Z0-9_]{0,79}$/.test(a.id)) continue;
    const values = Array.isArray(a.values) ? a.values.filter((v) => v && (v.id != null || v.name)) : [];
    const name = a.value_name ?? values[0]?.name ?? null;
    if (name == null && a.value_id == null) continue;
    out.push({ id: a.id, name: String(a.name || a.id).slice(0, 80), value: name == null ? "" : String(name).slice(0, 250), valueId: a.value_id ?? null, values });
  }
  return out;
}

/** Lo que se muestra en la ventana «Publicar de nuevo». */
async function relistDraft(poolId, rawCtx = {}) {
  const ctx = makeCtx(rawCtx);
  const c = await loadClosed(poolId, ctx);
  if (!c.ok) return c;
  const { pool, main, item, s } = c;
  const d = await api.getDescription(s.token, main.itemId, { fetchImpl: ctx.fetchImpl });
  const warnings = [];
  if (!d.ok && d.kind !== "not_found") warnings.push(`No se pudo leer la descripción (${d.message}): escribila de nuevo.`);
  const pictures = (Array.isArray(item.pictures) ? item.pictures : [])
    .filter((p) => p && PICTURE_ID.test(String(p.id || "")))
    .map((p) => ({ id: String(p.id), url: String(p.secure_url || p.url || "").replace(/^http:\/\//, "https://") }));
  if (!pictures.length) warnings.push("La publicación no tiene fotos que se puedan volver a usar.");
  const unit = pool.productId ? await mlPools.unitInfo(pool.productId, pool.variantId ?? null) : null;
  return {
    ok: true,
    draft: {
      poolId: pool.id, itemId: main.itemId, permalink: safePermalink(item.permalink) || main.permalink || null,
      status: item.status, subStatus: Array.isArray(item.sub_status) ? item.sub_status.slice(0, 5) : [],
      title: String(item.title || main.title || "").slice(0, 200),
      description: d.ok ? String(d.data?.plain_text || "").slice(0, 15000) : "",
      price: Number.isFinite(item.price) ? item.price : null, currency: item.currency_id || "ARS",
      quantity: Number.isInteger(item.available_quantity) && item.available_quantity > 0 ? item.available_quantity : null,
      sku: skuOf(item) || main.sku || null,
      pictures, attributes: copiedAttributes(item).map(({ id, name, value }) => ({ id, name, value })),
      linked: unit ? { name: unit.name, active: pool.active, unitsPerSale: pool.unitsPerSale || 1, assorted: !!pool.assorted } : null,
      titleLimit: rules.TITLE_LIMIT, photoLimit: rules.LISTING_PHOTOS,
      warnings,
    },
  };
}

/** Lo que mandó el panel, controlado. */
function parseRelist(raw, item) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("Datos inválidos");
  const text = (v, max) => (typeof v === "string" && v.length <= max && !v.includes("\u0000") ? v.trim() : null);
  const title = text(raw.title, 200);
  const description = text(raw.description ?? "", 15000);
  if (!title) return fail("Falta el título");
  if (title.length > rules.TITLE_LIMIT) return fail(`El título tiene más de ${rules.TITLE_LIMIT} letras`);
  if (description === null) return fail("Revisá la descripción");
  const priceText = String(raw.price ?? "").trim().replace(",", ".");
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(priceText) || Number(priceText) < 1) return fail("El precio tiene que ser un número con hasta dos decimales");
  const qty = Number(raw.quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 99999) return fail("La cantidad tiene que ser un entero entre 1 y 99999");
  const have = new Set((Array.isArray(item.pictures) ? item.pictures : []).map((p) => String(p?.id || "")));
  const pictureIds = Array.isArray(raw.pictureIds) ? [...new Set(raw.pictureIds.map(String))] : [];
  if (!pictureIds.length) return fail("Elegí al menos una foto");
  if (pictureIds.length > rules.LISTING_PHOTOS) return fail(`Mercado Libre admite hasta ${rules.LISTING_PHOTOS} fotos`);
  if (!pictureIds.every((id) => PICTURE_ID.test(id) && have.has(id))) return fail("Solo se pueden usar fotos de la publicación cerrada");
  const edits = {};
  const known = new Set(copiedAttributes(item).map((a) => a.id));
  const rawEdits = raw.attributes && typeof raw.attributes === "object" && !Array.isArray(raw.attributes) ? raw.attributes : {};
  for (const [k, v] of Object.entries(rawEdits)) {
    if (!known.has(k)) return fail(`La característica ${k} no está en la publicación`);
    const value = v == null ? "" : text(String(v), 250);
    if (value === null) return fail(`Revisá la característica ${k}`);
    edits[k] = value;
  }
  if (Object.prototype.hasOwnProperty.call(edits, "BRAND") && !edits.BRAND) return fail("Falta la marca (si no tiene, poné «Genérica»)");
  return { ok: true, title, description, price: Number(priceText), quantity: qty, pictureIds, edits };
}

/**
 * La publicación nueva, copiada de la cerrada (función pura, con tests). Lo que se cambió en la ventana reemplaza a
 * lo de la cerrada: título, precio, cantidad, fotos y las características editadas (vacía = no va). Lo demás
 * (categoría, tipo de publicación, estado, envío, garantía) queda igual. El título va como family_name, igual que
 * al publicar desde la web (mlPublishRules.itemBody).
 */
function relistBody(item, p) {
  const attributes = [];
  for (const a of copiedAttributes(item)) {
    if (Object.prototype.hasOwnProperty.call(p.edits, a.id)) {
      if (p.edits[a.id]) attributes.push({ id: a.id, value_name: p.edits[a.id] });
      continue;
    }
    if (a.values.length > 1) attributes.push({ id: a.id, values: a.values.map((v) => ({ ...(v.id != null ? { id: v.id } : {}), ...(v.name ? { name: v.name } : {}) })) });
    else attributes.push({ id: a.id, ...(a.valueId != null ? { value_id: a.valueId } : {}), ...(a.value ? { value_name: a.value } : {}) });
  }
  const saleTerms = (Array.isArray(item.sale_terms) ? item.sale_terms : [])
    .filter((t) => t && typeof t.id === "string" && (t.value_id != null || t.value_name))
    .map((t) => ({ id: t.id, ...(t.value_id != null ? { value_id: t.value_id } : {}), ...(t.value_name ? { value_name: t.value_name } : {}) }));
  return {
    family_name: p.title,
    category_id: item.category_id,
    price: p.price,
    currency_id: item.currency_id || "ARS",
    available_quantity: p.quantity,
    buying_mode: item.buying_mode || "buy_it_now",
    condition: item.condition || "new",
    listing_type_id: item.listing_type_id || "gold_special",
    pictures: p.pictureIds.map((id) => ({ id })),
    attributes,
    ...(saleTerms.length ? { sale_terms: saleTerms } : {}),
    shipping: { local_pick_up: !!item.shipping?.local_pick_up, free_shipping: !!item.shipping?.free_shipping },
  };
}

// ¿Ya hay otra publicación viva con el mismo SKU? Entonces ya la publicaron de nuevo (a mano o desde acá).
async function duplicateOf(s, item, ctx) {
  const sku = skuOf(item);
  if (!sku) return { ok: true, found: null };
  const r = await api.searchBySku(s.token, String(s.account.mlUserId || ""), sku, { fetchImpl: ctx.fetchImpl });
  if (!r.ok) return fail("No se pudo comprobar si ya está publicada de nuevo. No se publicó nada: probá en un rato.", 503);
  const others = (Array.isArray(r.data?.results) ? r.data.results : []).map(String).filter((id) => api.isId("item", id) && id !== item.id).slice(0, 5);
  for (const id of others) {
    const o = await api.getItem(s.token, id, { fetchImpl: ctx.fetchImpl });
    if (!o.ok) return fail("No se pudo comprobar si ya está publicada de nuevo. No se publicó nada: probá en un rato.", 503);
    if (LIVE.has(o.data?.status)) return { ok: true, found: id };
  }
  return { ok: true, found: null };
}

const running = new Set();

/** Publica de nuevo. Devuelve { ok, itemId, permalink, linked, active, warnings } o { ok: false, error }. */
async function relist(poolId, payload, actor, rawCtx = {}) {
  const key = String(poolId);
  if (running.has(key)) return fail("Ya se está publicando de nuevo", 409);
  running.add(key);
  try {
    return await relistLocked(poolId, payload, actor, rawCtx);
  } finally {
    running.delete(key);
  }
}

async function relistLocked(poolId, payload, actor, rawCtx) {
  const ctx = makeCtx(rawCtx);
  const c = await loadClosed(poolId, ctx);
  if (!c.ok) return c;
  const { pool, item, s } = c;
  const p = parseRelist(payload, item);
  if (!p.ok) return p;

  const dup = await duplicateOf(s, item, ctx);
  if (!dup.ok) return dup;
  if (dup.found) return fail(`Ya hay otra publicación con el mismo SKU (${dup.found}): si es la nueva, vinculala desde la lista en vez de publicar otra.`, 409);

  const body = relistBody(item, p);
  const v = await validateListing(s.token, body, "", ctx);
  if (!v.ok) return v;

  let r = await api.createItem(s.token, body, { fetchImpl: ctx.fetchImpl });
  if (!r.ok && r.kind === "auth") {
    // El acceso venció en el medio: seguro que no se creó. Se renueva una vez y se reintenta (como en mlPublish).
    const again = await getAccessToken({ now: ctx.now, cfg: ctx.cfg, fetchImpl: ctx.fetchImpl, force: true });
    if (again.ok) { s.token = again.token; r = await api.createItem(s.token, body, { fetchImpl: ctx.fetchImpl }); }
  }
  if (!r.ok || !api.isId("item", String(r.data?.id || ""))) {
    const rej = r.ok ? null : rules.rejection(r);
    if (!r.ok && r.kind === "rate_limit") await brake(ctx, r.retryAfterMs);
    if (rej) return fail(`Mercado Libre rechazó la publicación nueva y no se publicó nada: ${rej.reasons.join(" | ")}`, 400);
    if (!r.ok && (r.kind === "auth" || r.kind === "forbidden")) return fail(`Mercado Libre no dejó publicar (${r.status}: sin permiso). No se publicó nada.`, 403);
    // No se sabe si se creó: que no la publiquen dos veces sin mirar.
    await prisma.mlPool.update({ where: { id: pool.id }, data: { lastError: "Publicar de nuevo: Mercado Libre no respondió bien y no se sabe si la nueva se creó. Revisá en Mercado Libre antes de volver a probar." } });
    return fail("No se sabe si la publicación nueva se creó (Mercado Libre no respondió bien). Revisá en Mercado Libre antes de volver a probar.", 502);
  }

  const created = r.data;
  const warnings = [];
  const out = { ok: true, itemId: created.id, permalink: safePermalink(created.permalink), linked: false, active: false, warnings };
  try {
    // Lo primero: dejarlo anotado en la cerrada, para que no se publique dos veces.
    await prisma.mlCycle.create({ data: { poolId: pool.id, kind: "REPUBLICADA", result: created.id, detail: clip(`Publicada de nuevo como ${created.id} por ${actor || "el panel"}`) } });
    if (p.description) {
      const d = await api.setDescription(s.token, created.id, p.description, { fetchImpl: ctx.fetchImpl });
      if (!d.ok) warnings.push(`No se cargó la descripción: cargala a mano en Mercado Libre (${d.message}).`);
    }
    const fresh = await api.getItem(s.token, created.id, { fetchImpl: ctx.fetchImpl });
    const json = fresh.ok && String(fresh.data?.seller_id) === String(s.account.mlUserId) ? fresh.data : { ...created, seller_id: s.account.mlUserId };
    const rows = await saveItem(json, ctx);
    if (!pool.productId) return out;
    if (!json.user_product_id || !rows[0]?.poolId) {
      warnings.push("Mercado Libre todavía no la agrupó: en unos minutos tocá «Traer publicaciones» y vinculala con el producto.");
      return out;
    }
    // Primero la nueva queda vinculada con el mismo producto; recién después se suelta la cerrada.
    const link = await mlPools.linkPool(rows[0].poolId, { productId: pool.productId, variantId: pool.variantId, unitsPerSale: pool.unitsPerSale || 1, assorted: !!pool.assorted }, actor);
    if (!link.ok) { warnings.push(`Quedó publicada pero no se pudo vincular (${link.error}): vinculala desde la lista.`); return out; }
    out.linked = true;
    await prisma.mlCycle.create({ data: { poolId: rows[0].poolId, kind: "REPUBLICADA", result: null, detail: clip(`Publicada de nuevo desde ${item.id} (la cerró Mercado Libre) por ${actor || "el panel"}`) } });
    const off = pool.active ? await mlPools.deactivatePool(pool.id) : { ok: true };
    const un = off.ok ? await mlPools.unlinkPool(pool.id) : off;
    if (!un.ok) warnings.push(`La cerrada sigue vinculada (${un.error}): desvinculala desde la lista.`);
    if (pool.active) {
      const act = await mlPools.activatePool(rows[0].poolId, { choice: "web" }, actor, rawCtx);
      if (act.ok) out.active = true;
      else warnings.push(`Quedó vinculada, pero no se pudo activar todavía (${act.error}): activala desde la lista.`);
    }
  } catch (err) {
    console.error("[mercadolibre] publicar de nuevo:", err);
    warnings.push(`Se publicó ${created.id}, pero algo falló después: revisá la lista antes de volver a probar.`);
  }
  return out;
}

module.exports = { relistDraft, relist, relistBody, parseRelist, copiedAttributes };
