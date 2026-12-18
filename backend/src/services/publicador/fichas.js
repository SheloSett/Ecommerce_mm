// Fichas del publicador (01/12/2026): el publicador de trastienda adentro de la tienda. Crear, guardar con
// versión (dos personas no se pisan), fotos (limpias como en trastienda y en Cloudinary), que Claude las lea y
// arme la ficha, separar por color, títulos, categorías con lo que más se busca, y "puede que ya lo tengas".
// Publicar está en publish.js. Reglas en rules.js; Claude en lector.js. Ver la especificación de trastienda en
// la lista privada (publicador-trastienda-spec.md).
const crypto = require("crypto");
const sharp = require("sharp");
const prisma = require("../../lib/prisma");
const rules = require("./rules");
const lector = require("./lector");
const api = require("../ml/mlApi");
const mlPublish = require("../ml/mlPublish");
const { makeCtx, brake } = require("../ml/mlSync");
const { uploadBuffer, deleteByUrl } = require("../../config/cloudinary");

const { effectiveUnitPrice } = require("../../utils/pricing");
const { Problem } = rules;

function webPrices(product) {
  const rows = [];
  for (const audience of ["MINORISTA", "MAYORISTA"]) {
    if (product.visibility !== "AMBOS" && product.visibility !== audience) continue;
    const variants = product.variants.length
      ? product.variants.filter((v) => v.active && (v.visibility === "AMBOS" || v.visibility === audience))
      : [null];
    const amounts = variants.map((variant) => effectiveUnitPrice({ product, variant, isMayorista: audience === "MAYORISTA", quantity: 1 }));
    if (amounts.length) rows.push({ audience, min: Math.min(...amounts), max: Math.max(...amounts), currency: product.currency });
  }
  return rows;
}

// GP-33/HT-404 y GP-33_HT-404 contienen dos modelos. GP33 no coincide con GP330.
function skuParts(sku) {
  const text = String(sku || "").toUpperCase();
  const parts = text.split(/[/_\s]+|-(?=[A-Z]+-?\d)/);
  return new Set([text, ...parts].map((p) => p.replace(/[^A-Z0-9]/g, "")).filter((p) => p.length >= 3 && /[A-Z]/.test(p) && /\d/.test(p)));
}

function skuCandidates(code, listings) {
  const parts = skuParts(code);
  const seen = new Set();
  return listings.filter((l) => {
    if (seen.has(l.itemId) || ![...skuParts(l.sku)].some((part) => parts.has(part))) return false;
    seen.add(l.itemId);
    return true;
  });
}

function ownListings() {
  return prisma.mlListing.findMany({ where: { status: { in: ["active", "paused"] } }, select: {
    itemId: true, sku: true, title: true, status: true, permalink: true, price: true, thumbnail: true,
  } });
}

async function possibleDuplicates(sku) {
  return skuCandidates(sku, await ownListings()).slice(0, 5);
}
const LOCKED = new Set(["publishing", "published", "partial", "uncertain"]);
const PHOTO_EAGER = { quality: 92, fetch_format: "jpg" }; // ya viene limpia: se guarda tal cual, en JPEG

// ── Límites de uso (los de trastienda): por persona por hora y para todo el equipo por día. En memoria: un
// reinicio los vacía, que acá no hace daño (son para no gastar de más por un error o un apuro).
const LIMITS = {
  photos: { hour: 60 },
  draft: { hour: 40, day: 300 },
  sort: { hour: 20, day: 120 },
  titles: { hour: 40, day: 300 },
  categories: { hour: 120 },
};
const hits = new Map(); // `${kind}:${who}` → [timestamps]; `${kind}:*` → [timestamps]
function spend(kind, who, now = Date.now()) {
  const lim = LIMITS[kind];
  const keep = (key, windowMs) => {
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    hits.set(key, list);
    return list;
  };
  const mine = keep(`${kind}:${who || "?"}`, 3600_000);
  const all = keep(`${kind}:*`, 86400_000);
  if (lim.hour && mine.length >= lim.hour) throw new Problem("Llegaste al límite de esta hora. Probá más tarde.", 429);
  if (lim.day && all.length >= lim.day) throw new Problem("El equipo llegó al límite de hoy. Probá mañana.", 429);
  mine.push(now);
  all.push(now);
}
function resetLimits() { hits.clear(); }

// ── Lectura ──────────────────────────────────────────────────────────────────

async function loadFicha(id, { tx = prisma } = {}) {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new Problem("No existe esa ficha.", 404);
  const f = await tx.pubFicha.findUnique({ where: { id }, include: { photos: { orderBy: [{ position: "asc" }, { createdAt: "asc" }] } } });
  if (!f) throw new Problem("No existe esa ficha.", 404);
  return f;
}

// La ficha completa para el panel (product_json de trastienda).
function fichaJson(f) {
  const photos = (f.photos || []).map((p) => ({ id: p.id, url: p.url }));
  return {
    id: f.id, sku: f.sku, data: f.data, version: f.version, state: f.state, result: f.result || null, productId: f.productId,
    updatedAt: f.updatedAt, updatedBy: f.updatedBy, createdBy: f.createdBy, photos,
    problems: rules.publishProblems(f.data, photos),
  };
}

/** Las fichas, la más reciente primero, con lo justo para la lista y "Seguí donde dejaste". */
async function list() {
  const rows = await prisma.pubFicha.findMany({
    orderBy: { updatedAt: "desc" },
    take: 500,
    include: { photos: { orderBy: [{ position: "asc" }, { createdAt: "asc" }] } },
  });
  const priceFields = { price: true, salePrice: true, wholesalePrice: true, wholesaleSalePrice: true, priceTiers: true, wholesalePriceTiers: true, visibility: true };
  const products = await prisma.product.findMany({
    where: { id: { in: [...new Set(rows.map((f) => f.productId).filter(Boolean))] } },
    select: { id: true, currency: true, ...priceFields, variants: { select: { ...priceFields, active: true } } },
  });
  const prices = new Map(products.map((product) => [product.id, webPrices(product)]));
  return rows.map((f) => {
    const j = fichaJson(f);
    const cover = rules.shown(f.data, j.photos)[0] || j.photos[0] || null;
    return {
      id: f.id, sku: f.sku, title: f.data?.title || "", price: f.data?.price || 0, state: f.state,
      problems: j.problems.length, cover: cover?.url || null, updatedAt: f.updatedAt, updatedBy: f.updatedBy,
      version: f.version, productId: f.productId, webPrices: prices.get(f.productId) || [],
      mlIds: [...new Set([...(f.result?.items || []).map((i) => i.itemId), ...(f.result?.alreadyInMl || []).flatMap((a) => a.itemIds || [])])],
      items: Array.isArray(f.result?.items) ? f.result.items : [],
    };
  });
}

// El precio de hoy en Mercado Libre de cada publicación (la lista del publicador). missing: por qué no hay precio de
// cada una que no lo tiene. Historia (el dueño: «no me sabe decir los precios de ML»):
//  · hasta el 16/12/2026 pedía /items/bulk con attributes=id,price…: en esa dirección cada dato va con «body.»
//    adelante (body.price); sin eso Mercado Libre no mandaba el precio y todas salían «No disponible».
//  · del 16 al 18/12 pedía /items?ids=… (la forma vieja, que Mercado Libre reemplazó por /items/bulk desde octubre
//    de 2026): fallaba entera y el panel mostraba «no se pudo consultar (error 502)» en todas.
// Ahora se pide cada publicación por su lado (/items/MLA…, la misma consulta que usa la sincronización todos los
// días), de a 4 a la vez: si falla una, las demás siguen y la que falló dice por qué.
const PRICE_FIELDS = "id,price,currency_id,seller_id,status";
async function liveMlPrices(ids, rawCtx = {}) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 20 || ids.some((id) => !api.isId("item", id))) throw new Problem("Publicaciones inválidas.");
  const { ctx, s } = await mlSession(rawCtx);
  if (!s.ok) throw new Problem(s.error, s.status || 503);
  const prices = {};
  const missing = {};
  let slowDown = false;
  const one = async (id) => {
    // Si Mercado Libre pidió esperar, no se le sigue preguntando
    if (slowDown) { missing[id] = "Mercado Libre pidió esperar un rato antes de seguir consultando"; return; }
    const r = await api.call({ path: `/items/${id}?attributes=${PRICE_FIELDS}`, token: s.token, fetchImpl: ctx.fetchImpl });
    if (!r.ok) {
      if (r.kind === "rate_limit") {
        // Frena la cuenta un rato (como la sincronización) una sola vez, aunque contesten 429 varias juntas
        const first = !slowDown;
        slowDown = true;
        if (first) await brake(ctx, r.retryAfterMs);
        missing[id] = "Mercado Libre pidió esperar un rato antes de seguir consultando";
      }
      else if (r.kind === "not_found") missing[id] = "Mercado Libre no la encontró (código 404)";
      else missing[id] = `Mercado Libre no la devolvió: ${r.message}`;
      return;
    }
    const body = r.data && typeof r.data === "object" ? r.data : {};
    if (String(body.seller_id) !== String(s.account.mlUserId)) missing[id] = "es de otra cuenta de Mercado Libre";
    else if (!Number.isFinite(body.price)) missing[id] = "Mercado Libre no pasó el precio";
    else prices[id] = { amount: body.price, currency: body.currency_id, status: body.status || null };
  };
  const queue = [...new Set(ids)];
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) await one(queue.shift());
  }));
  return { prices, missing };
}

async function get(id) {
  return fichaJson(await loadFicha(id));
}

// ── Crear y guardar ──────────────────────────────────────────────────────────

/** Nueva ficha con el código del producto (el de la bolsa o etiqueta). Avisa si ya está en la web o en ML. */
async function create({ sku } = {}, actor) {
  const code = String(sku || "").trim().toUpperCase().replace(/\//g, "_");
  if (!rules.SKU_RE.test(code)) throw new Problem("El código tiene que tener letras, números, guiones o guiones bajos (hasta 60).");
  const taken = await prisma.pubFicha.findFirst({ where: { sku: { equals: code, mode: "insensitive" } }, select: { id: true } });
  if (taken) throw new Problem("Ese SKU ya está cargado.", 409);
  const [inWeb, listings] = await Promise.all([
    prisma.product.findFirst({ where: { sku: { equals: code, mode: "insensitive" } }, select: { id: true, name: true } }),
    ownListings(),
  ]);
  const inMl = listings.find((l) => l.sku?.toUpperCase() === code)
    || listings.find((l) => l.sku?.toUpperCase().startsWith(code + "-"));
  const possibleMl = inMl ? [] : skuCandidates(code, listings).slice(0, 5);
  const f = await prisma.pubFicha.create({
    data: { sku: code, data: rules.defaultData(code), createdBy: actor || null, updatedBy: actor || null },
    include: { photos: true },
  });
  return { ...fichaJson(f), inWeb: inWeb || null, inMl: inMl || null, possibleMl };
}

// Cambio con la versión que tenía la pantalla: si otra persona guardó antes, 409 (como trastienda).
async function bump(f, version, data, actor, extra = {}) {
  if (LOCKED.has(f.state)) throw new Problem(f.state === "publishing" ? "Se está publicando: esperá a que termine." : "Esta ficha ya se publicó: no se puede cambiar.", 409);
  if (Number(version) !== f.version) throw new Problem("Otra persona guardó cambios. Recargá la ficha antes de volver a guardar.", 409);
  const r = await prisma.pubFicha.updateMany({
    where: { id: f.id, version: f.version },
    data: { data, version: f.version + 1, state: "draft", updatedBy: actor || null, ...extra },
  });
  if (r.count !== 1) throw new Problem("Otra persona guardó cambios. Recargá la ficha antes de volver a guardar.", 409);
}

// Se vuelve a comprobar al publicar por si lo eliminaron después de guardar la ficha.
async function selectedSupplier(data) {
  if (data.channels?.web === false || !data.web?.supplierId) return null;
  const supplier = await prisma.supplier.findUnique({ where: { id: data.web.supplierId }, select: { id: true, name: true } });
  if (!supplier) throw new Problem("El proveedor elegido ya no está disponible. Elegí otro o dejá «Sin proveedor».");
  return supplier;
}

/** Guardar un paso: { data, version }. */
async function save(id, { data, version } = {}, actor) {
  const f = await loadFicha(id);
  const clean = rules.productData(data, f.photos.map((p) => p.id));
  await selectedSupplier(clean);
  await bump(f, version, clean, actor);
  return get(id);
}

async function validateDraft(id, data) {
  const ficha = await loadFicha(id);
  const clean = rules.productData(data, ficha.photos.map((photo) => photo.id));
  await selectedSupplier(clean);
  return { problems: rules.publishProblems(clean, ficha.photos) };
}

/** Borrar una ficha que no se publicó (y sus fotos de Cloudinary). */
async function remove(id, version) {
  const f = await loadFicha(id);
  if (f.state !== "draft") throw new Problem("Solo se puede borrar una ficha que no se publicó.", 409);
  const deleted = await prisma.pubFicha.deleteMany({ where: { id: f.id, state: "draft", version: version ?? f.version, productId: null } });
  if (!deleted.count) throw new Problem("La ficha cambió. Recargá la lista antes de eliminarla.", 409);
  for (const p of f.photos) deleteByUrl?.(p.url)?.catch?.(() => {});
  return { ok: true };
}

// ── Fotos ────────────────────────────────────────────────────────────────────

// Igual que trastienda (domain.clean_photo): hasta 8 MB, JPEG/PNG/WebP, hasta 26 MP; derecha según EXIF, sobre
// fondo blanco, hasta 2400 px de lado, JPEG calidad 92.
async function cleanPhoto(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Problem("La foto llegó vacía.");
  if (buffer.length > 8 * 1024 * 1024) throw new Problem("La foto pesa más de 8 MB.", 413);
  let meta;
  try {
    meta = await sharp(buffer, { limitInputPixels: 26_000_000 }).metadata();
  } catch {
    throw new Problem("Eso no es una foto (o es demasiado grande).");
  }
  if (!["jpeg", "png", "webp"].includes(meta.format)) throw new Problem("La foto tiene que ser JPG, PNG o WebP.");
  return sharp(buffer, { limitInputPixels: 26_000_000 })
    .rotate()
    .flatten({ background: "#ffffff" })
    .resize({ width: 2400, height: 2400, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 92 })
    .toBuffer();
}

/** Subir una foto: { buffer, version }. Va al final y desmarca "fotos revisadas". */
async function addPhoto(id, { buffer, version } = {}, actor, { upload = uploadBuffer } = {}) {
  spend("photos", actor);
  const f = await loadFicha(id);
  if (f.photos.length >= rules.MAX_PHOTOS) throw new Problem(`Una ficha admite hasta ${rules.MAX_PHOTOS} fotos.`);
  if (Number(version) !== f.version) throw new Problem("Otra persona guardó cambios. Recargá la ficha antes de volver a guardar.", 409);
  if (LOCKED.has(f.state)) throw new Problem("Esta ficha ya se publicó: no se puede cambiar.", 409);
  const clean = await cleanPhoto(buffer);
  const digest = crypto.createHash("sha256").update(clean).digest("hex");
  const up = await upload(clean, "publicador", PHOTO_EAGER);
  const url = String(up?.secure_url || "");
  if (!/^https:\/\//.test(url)) throw new Problem("No se pudo guardar la foto. Probá de nuevo.", 502);
  const last = f.photos.reduce((m, p) => Math.max(m, p.position), -1);
  await prisma.pubFoto.create({ data: { fichaId: f.id, url, digest, position: last + 1 } });
  await bump(f, version, { ...f.data, photos_verified: false }, actor);
  return get(id);
}

/** Ordenar las fotos: { order: [ids, todas], version }. */
async function orderPhotos(id, { order, version } = {}, actor) {
  const f = await loadFicha(id);
  const ids = f.photos.map((p) => p.id);
  if (!Array.isArray(order) || order.length !== ids.length || new Set(order).size !== ids.length || !order.every((x) => ids.includes(x))) {
    throw new Problem("El orden de las fotos no coincide con la ficha. Recargá la página.", 409);
  }
  await bump(f, version, { ...f.data, photos_verified: false }, actor);
  await prisma.$transaction(order.map((photoId, i) => prisma.pubFoto.update({ where: { id: photoId }, data: { position: i } })));
  return get(id);
}

/** Quitar una foto: también sale de las variantes y de las apartadas. */
async function deletePhoto(id, photoId, { version } = {}, actor) {
  const f = await loadFicha(id);
  const photo = f.photos.find((p) => p.id === photoId);
  if (!photo) throw new Problem("Esa foto ya no está en la ficha.", 404);
  const data = { ...f.data, photos_verified: false };
  if (Array.isArray(data.skip_photos)) {
    data.skip_photos = data.skip_photos.filter((x) => x !== photoId);
    if (!data.skip_photos.length) delete data.skip_photos;
  }
  if (Array.isArray(data.variants)) data.variants = data.variants.map((v) => ({ ...v, photos: v.photos.filter((x) => x !== photoId) }));
  await bump(f, version, data, actor);
  await prisma.pubFoto.delete({ where: { id: photoId } });
  deleteByUrl?.(photo.url)?.catch?.(() => {});
  return get(id);
}

// ── Categorías (con lo que más busca la gente) ───────────────────────────────

const cache = new Map(); // clave → { at, value }
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  if (value?.ok !== false) cache.set(key, { at: Date.now(), value });
  return value;
}

async function mlSession(rawCtx) {
  const ctx = makeCtx(rawCtx);
  const s = await mlPublish.session(ctx);
  return { ctx, s };
}

/** Buscar categorías por nombre: hasta 3. */
async function searchCategories(q, actor, rawCtx = {}) {
  const text = String(q || "").replace(/\s+/g, " ").trim();
  if (text.length < 2) return { categories: [] };
  spend("categories", actor);
  const { ctx, s } = await mlSession(rawCtx);
  if (!s.ok) throw new Problem(s.error, s.status || 400);
  return { categories: await mlPublish.suggestCategories(s.token, text, ctx) };
}

/** Una categoría: nombre, ruta, lo que más busca la gente (hasta 12) y sus características. */
async function categoryInfo(id, rawCtx = {}) {
  if (!api.isId("category", String(id || ""))) throw new Problem("Categoría inválida.");
  const { ctx, s } = await mlSession(rawCtx);
  if (!s.ok) throw new Problem(s.error, s.status || 400);
  const info = await cached(`cat:${id}`, 86400_000, () => mlPublish.categoryInfo(s.token, id, ctx));
  if (!info.ok) throw new Problem(info.error, info.status || 502);
  const trends = await cached(`trends:${id}`, 86400_000, async () => {
    const r = await api.getTrends(s.token, id, { fetchImpl: ctx.fetchImpl });
    return r.ok && Array.isArray(r.data) ? r.data.map((t) => String(t?.keyword || "").trim()).filter(Boolean).slice(0, 12) : [];
  });
  return { id, name: info.category.name, path: info.category.path, trends, attributes: info.attributes, attributeDefinitions: info.attributeDefinitions };
}

// ── Claude ───────────────────────────────────────────────────────────────────

// Número de foto en la ficha (1 en adelante) → id.
const idAt = (photos, n) => photos[n - 1]?.id;

/**
 * Leer las fotos con Claude y armar la ficha (el ai-draft de trastienda). No guarda nada: devuelve lo que la
 * pantalla carga en el formulario. Si Mercado Libre está conectado, busca la categoría y sus características.
 */
async function aiDraft(id, { notes = "" } = {}, actor, rawCtx = {}) {
  const note = String(notes || "").slice(0, 2000);
  const f = await loadFicha(id);
  if (!f.photos.length) throw new Problem("Subí al menos una foto antes de pedir el borrador.");
  spend("draft", actor);
  const client = rawCtx.aiClient !== undefined ? rawCtx.aiClient : lector.getClient();
  const urls = f.photos.map((p) => p.url);

  // a. ¿Varios colores? ¿Cuál es el papel?
  let split = null;
  if (urls.length >= 2 && urls.length <= 40) split = await lector.sortPhotos(client, urls);
  // b. Hasta 6 fotos: el papel, una por color, el resto.
  const picked = lector.pick(urls.length, split);
  const pickedUrls = picked.map((i) => urls[i]);

  // c. Categoría y características (si Mercado Libre está conectado).
  let categories = [];
  let category = null;
  let attributes = [];
  let query = "";
  let mlError = false;
  const extraDoubts = [];
  const presets = {};
  const { ctx, s } = await mlSession(rawCtx);
  if (s.ok) {
    try {
      let categoryId = f.data.category;
      if (!categoryId) {
        const idf = await lector.identify(client, pickedUrls, note);
        query = idf.query;
        categories = query ? await mlPublish.suggestCategories(s.token, query, ctx) : [];
        categoryId = categories[0]?.id;
      }
      if (categoryId) {
        const info = await categoryInfo(categoryId, rawCtx).catch(() => null);
        if (!info) mlError = true;
        if (info) {
          category = info;
          attributes = info.attributes;
          const cat = await api.getCategoryAttributes(s.token, info.id, { fetchImpl: ctx.fetchImpl });
          if (cat.ok && Array.isArray(cat.data) && cat.data.some((a) => a?.id === "EMPTY_GTIN_REASON")) {
            presets.EMPTY_GTIN_REASON = "El producto no tiene código registrado";
            extraDoubts.push("¿El producto o su envase tiene código de barras? Si lo tiene, cargalo en «Código de barras».");
          }
        }
      }
    } catch (err) {
      if (err instanceof Problem && err.status !== 502) throw err;
      mlError = true;
    }
  } else {
    mlError = true;
  }

  // d. El borrador.
  const colors = split?.colors?.map((c) => c.value) || [];
  const d = await lector.draft(client, { sku: f.sku, urls: pickedUrls, notes: note, category: category?.name || null, attributes, colors });

  // e. Los números de foto del borrador son de las fotos que miró: pasarlos al orden de la ficha.
  const toFicha = (n) => (picked[n - 1] != null ? picked[n - 1] + 1 : null);
  const paperNumbers = new Set([...(split?.paper || []), ...d.paperPhotos.map(toFicha).filter(Boolean)]);
  const variants = (split?.colors || []).map((c) => ({ value: c.value, photos: c.photos.map((n) => idAt(f.photos, n)).filter(Boolean) }));
  return {
    title: d.title,
    description: d.description,
    attributes: { ...presets, ...d.attributes },
    attributeNames: Object.fromEntries(attributes.map((a) => [a.id, a.name])),
    doubts: [...extraDoubts, ...d.doubts].slice(0, 20),
    stock: d.stock,
    package: d.package,
    paperText: d.paperText,
    paperPhotos: [...paperNumbers].map((n) => idAt(f.photos, n)).filter(Boolean),
    photoIssues: d.photoIssues.map((i) => ({ photo: toFicha(i.photo), reason: i.reason })).filter((i) => i.photo),
    variants: variants.length > 1 ? variants : [],
    categories: categories.map((c) => ({ id: c.id, name: c.name })),
    category: category ? { id: category.id, name: category.name, path: category.path } : null,
    query,
    mlError,
    productType: d.productType,
    confidence: d.confidence,
    photosRead: d.photosRead,
  };
}

/** Separar las fotos por color con Claude (no guarda). */
async function suggestVariants(id, actor, rawCtx = {}) {
  const f = await loadFicha(id);
  if (f.photos.length < 2) throw new Problem("Subí las fotos de todos los colores antes de separarlas.");
  spend("sort", actor);
  const client = rawCtx.aiClient !== undefined ? rawCtx.aiClient : lector.getClient();
  const r = await lector.sortPhotos(client, f.photos.map((p) => p.url));
  return {
    variants: r.colors.map((c) => ({ value: c.value, photos: c.photos.map((n) => idAt(f.photos, n)).filter(Boolean) })),
    paperPhotos: r.paper.map((n) => idAt(f.photos, n)).filter(Boolean),
  };
}

/** Proponer títulos con Claude: { title, attributes } (lo que está en la pantalla). */
async function titles(id, { title = "", attributes = {} } = {}, actor, rawCtx = {}) {
  const f = await loadFicha(id);
  spend("titles", actor);
  const facts = {};
  for (const [k, v] of Object.entries(attributes && typeof attributes === "object" ? attributes : {})) {
    if (/^(SELLER_|VALUE_|IMPORT_|EMPTY_)/.test(k) || typeof v !== "string" || !v.trim()) continue;
    facts[k] = v.trim().slice(0, 200);
  }
  let words = [];
  if (f.data?.category) {
    const info = await categoryInfo(f.data.category, rawCtx).catch(() => null);
    words = info?.trends || [];
  }
  const client = rawCtx.aiClient !== undefined ? rawCtx.aiClient : lector.getClient();
  return { titles: await lector.titles(client, String(title || f.data?.title || "").slice(0, 160), facts, words) };
}

// ── "Puede que ya lo tengas" ─────────────────────────────────────────────────

const words = (t) => new Set(String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").split(/[^a-z0-9]+/).filter((w) => w.length >= 2));
function jaccard(a, b) {
  const A = words(a);
  const B = words(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

/** Publicaciones de ML, productos de la web y otras fichas con un título parecido (≥ 0,6), hasta 5. */
async function similar(id, title) {
  const f = await loadFicha(id);
  const t = String(title || f.data?.title || "").trim();
  if (!t) return { similar: [] };
  const [listings, products, fichas] = await Promise.all([
    ownListings(),
    prisma.product.findMany({ select: { id: true, name: true, sku: true, images: true, price: true } }),
    prisma.pubFicha.findMany({ where: { id: { not: f.id } }, select: { id: true, sku: true, data: true, state: true } }),
  ]);
  const found = [];
  const candidates = skuCandidates(f.sku, listings);
  const skuIds = new Set(candidates.map((l) => l.itemId));
  const seen = new Set();
  for (const l of [...candidates, ...listings]) {
    if (seen.has(l.itemId)) continue;
    seen.add(l.itemId);
    const score = skuIds.has(l.itemId) ? 1 : jaccard(t, l.title);
    if (score >= 0.6) found.push({ score, where: l.status === "active" ? "ml_activa" : "ml_pausada", id: l.itemId, title: l.title, sku: l.sku, price: l.price, link: l.permalink, thumbnail: l.thumbnail });
  }
  for (const p of products) {
    const score = jaccard(t, p.name);
    if (score >= 0.6) found.push({ score, where: "web", id: p.id, title: p.name, price: p.price, sku: p.sku, thumbnail: Array.isArray(p.images) ? p.images[0] || null : null });
  }
  for (const x of fichas) {
    const score = jaccard(t, x.data?.title);
    if (score >= 0.6) found.push({ score, where: "ficha", id: x.id, title: x.data?.title, sku: x.sku });
  }
  found.sort((a, b) => b.score - a.score);
  return { similar: found.slice(0, 5).map((x) => ({ ...x, score: Math.round(x.score * 100) / 100 })) };
}

module.exports = {
  list, get, create, save, validateDraft, remove, possibleDuplicates, liveMlPrices, addPhoto, orderPhotos, deletePhoto, aiDraft, suggestVariants, titles,
  searchCategories, categoryInfo, similar, cleanPhoto, fichaJson, loadFicha, selectedSupplier, jaccard, resetLimits, LOCKED,
};
