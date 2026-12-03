// "Publicar en Mercado Libre" desde Productos → Mercado Libre → "En la página y no en Mercado Libre".
//
// 1. draft: arma el borrador de un producto de la página: la categoría que propone Mercado Libre, sus
//    características, el título, la descripción y las características que completa la IA
//    (mlPublishAi.js), las medidas del paquete (las del producto más el margen de la casa), las
//    variantes que faltan publicar y las fotos. No toca Mercado Libre más que para leer.
// 2. fees: cuánto se queda Mercado Libre a un precio (el precio se pregunta cada vez: suele ser más
//    alto que en la página por la comisión).
// 3. publish: con lo que la persona revisó y confirmó, controla las reglas de la casa
//    (mlPublishRules.js), prueba cada publicación con /items/validate (si una falla no se crea
//    ninguna), crea una por variante, carga la descripción, y la deja vinculada y compartiendo stock
//    con el producto o la variante de la página.
//
// Seguridad: solo con la cuenta conectada y verificada (users/me = ML_EXPECTED_USER_ID); las fotos solo
// pueden ser las del producto en la página; un producto se publica de a una vez.
const prisma = require("../../lib/prisma");
const api = require("./mlApi");
const rules = require("./mlPublishRules");
const ai = require("./mlPublishAi");
const { getAccessToken, ACCOUNT_ID } = require("./mlAuth");
const { makeCtx, brake } = require("./mlSync");
const { saveItem } = require("./mlListings");
const mlPools = require("./mlPools");

const SITE_URL = (process.env.FRONTEND_URL || "https://igwtstore.com.ar").split(",")[0].trim().replace(/\/+$/, "");
const MAX_PHOTOS = 30;

const toId = (v) => {
  const n = typeof v === "number" ? v : parseInt(v, 10);
  return Number.isInteger(n) && n > 0 && String(v).trim() === String(n) ? n : null;
};
const fail = (error, status = 400, extra = {}) => ({ ok: false, error, status, ...extra });
const unitKey = (productId, variantId) => `${productId}:${variantId ?? ""}`;

function stripHtml(html) {
  return String(html || "")
    .replace(/<\s*(br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'")
    .split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n")
    .slice(0, 4000);
}

// Fotos del producto: solo direcciones https (las relativas, del propio sitio). url es la que se
// muestra en el panel; ml, la que se le pasa a Mercado Libre y a la IA (en JPG).
function productPhotos(product) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(product.images) ? product.images : []) {
    if (typeof raw !== "string" || raw.length > 600) continue;
    const url = raw.startsWith("/") && !raw.startsWith("//") ? `${SITE_URL}${raw}` : raw;
    if (!/^https:\/\/[^\s"'<>]+$/i.test(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, ml: rules.jpgUrl(url) });
    if (out.length >= MAX_PHOTOS) break;
  }
  return out;
}

function comboOf(variant) {
  return Array.isArray(variant?.combination) ? variant.combination.filter((c) => c && c.value) : [];
}

// Lo que falta publicar: el producto (sin variantes) o sus variantes activas sin vínculo. hasVariants:
// si el producto tiene variantes, aunque estén todas inactivas (el vínculo pide una variante, así que
// en ese caso no hay qué publicar).
function unitsOf(product, linkedKeys, hasVariants = false) {
  const variants = (product.variants || []).filter((v) => v.active !== false);
  if (!variants.length) {
    if (hasVariants || linkedKeys.has(unitKey(product.id, null))) return [];
    return [{ variantId: null, value: "", names: [], sku: product.sku || null, qty: product.stockUnlimited ? null : product.stock, unlimited: !!product.stockUnlimited }];
  }
  return variants
    .filter((v) => !linkedKeys.has(unitKey(product.id, v.id)))
    .map((v) => {
      const combo = comboOf(v);
      return {
        variantId: v.id, value: combo.map((c) => String(c.value)).join(" / ").slice(0, 60), names: combo.map((c) => String(c.name || "")),
        sku: v.sku || null, qty: v.stockUnlimited ? null : v.stock, unlimited: !!v.stockUnlimited,
      };
    });
}

function measureUnits(attribute) {
  if (attribute.value_type !== "number_unit") return {};
  const units = (attribute.allowed_units || []).map((u) => u.id).filter(Boolean);
  // Los borradores anteriores interpretan alto, ancho y largo sin unidad como centímetros.
  if (/^(?:(?:ITEM|PRODUCT)_)?(?:WIDTH|HEIGHT|LENGTH)$/.test(attribute.id) && units.includes("cm")) return { units, defaultUnit: "cm" };
  if (attribute.default_unit && (!units.length || units.includes(attribute.default_unit))) return { units, defaultUnit: attribute.default_unit };
  return { units, defaultUnit: units.includes("cm") ? "cm" : units[0] || null };
}

// Características que puede completar una persona o la IA (como el publicador): sin las propias, las
// de solo lectura ni las que deduce Mercado Libre; primero las obligatorias.
function categoryAttributes(raw) {
  const list = [];
  for (const a of Array.isArray(raw) ? raw : []) {
    if (!a || typeof a.id !== "string" || !/^[A-Z][A-Z0-9_]{0,79}$/.test(a.id)) continue;
    const tags = a.tags || {};
    if (rules.OWN_ATTRIBUTES.has(a.id) || tags.read_only || tags.hidden || tags.fixed || tags.inferred) continue;
    // En texto y números, values son sugerencias; list y boolean tienen opciones cerradas.
    const allowCustom = ["string", "number", "number_unit"].includes(a.value_type) && !tags.restricted_values;
    const values = Array.isArray(a.values) ? a.values : [];
    list.push({
      id: a.id,
      name: String(a.name || a.id).slice(0, 80),
      required: !!(tags.required || tags.catalog_required || tags.conditional_required),
      values: (allowCustom ? values.slice(0, 25) : values).map((v) => String(v?.name || "")).filter(Boolean),
      allowCustom,
      variation: !!tags.allow_variations,
      number: a.value_type === "number",
      ...measureUnits(a),
      // Admite varios valores (01/12/2026, el publicador: se marcan con casillas y se mandan juntos)
      multiple: !!tags.multivalued,
    });
  }
  list.sort((x, y) => Number(y.required) - Number(x.required));
  return list.slice(0, 30);
}

async function session(ctx) {
  const account = await prisma.mlAccount.findUnique({ where: { id: ACCOUNT_ID } });
  if (!account || account.status !== "CONECTADA") return fail("Mercado Libre no está conectado");
  // Apagado es el interruptor del dueño: no se lee ni se escribe nada en Mercado Libre.
  if (account.mode === "APAGADO") return fail("Mercado Libre está en modo Apagado: el dueño lo cambia en Configuración → Mercado Libre");
  if (account.pausedUntil && account.pausedUntil > ctx.now()) return fail("Mercado Libre pidió bajar el ritmo: probá en unos minutos", 429);
  const t = await getAccessToken({ now: ctx.now, cfg: ctx.cfg, fetchImpl: ctx.fetchImpl });
  if (!t.ok) return fail(t.message);
  return { ok: true, token: t.token, account };
}

async function apiFailed(r, ctx, what) {
  if (r.kind === "rate_limit") await brake(ctx, r.retryAfterMs);
  return fail(`${what}: ${r.message}`, r.kind === "rate_limit" ? 429 : 502);
}

// /items/validate no crea publicaciones. Un corte en esta consulta se puede reintentar.
async function validateListing(token, body, variant, ctx) {
  const validate = () => api.validateItem(token, body, { fetchImpl: ctx.fetchImpl });
  let r = await validate();
  if (!r.ok && (r.kind === "transient" || r.status === 408)) {
    await ctx.sleep?.(700);
    r = await validate();
  }
  if (r.ok) return { ok: true };
  const rejected = rules.rejection(r);
  const named = variant ? ` «${variant}»` : "";
  if (rejected) {
    if (rejected.warningsOnly) return { ok: true };
    return fail(`Mercado Libre rechazó la publicación${named} y no se publicó nada: ${rejected.reasons.join(" | ")}`, 400, {
      problems: rejected.reasons, causes: Array.isArray(r.data?.cause) ? r.data.cause : [],
    });
  }
  let reason = r.message;
  let action = "Volvé a intentar en unos minutos.";
  if (r.kind === "rate_limit") {
    const minutes = Math.ceil(await brake(ctx, r.retryAfterMs) / 60000);
    reason = "Mercado Libre pidió reducir la cantidad de consultas.";
    action = `Volvé a intentar en ${minutes} ${minutes === 1 ? "minuto" : "minutos"}.`;
  } else if (r.kind === "auth" || r.kind === "forbidden") {
    reason = r.kind === "auth" ? "Mercado Libre no aceptó la autorización de la cuenta." : "Mercado Libre denegó el acceso a la validación.";
    action = "Revisá la conexión y los permisos de la cuenta en Configuración → Mercado Libre.";
  } else if (r.kind === "not_found") {
    reason = "Mercado Libre no encontró el recurso solicitado al validar la publicación.";
  }
  const code = r.status ? ` (HTTP ${r.status})` : "";
  return fail(`Falló la validación previa de Mercado Libre${named}${code}. ${reason.replace(/[.\s]+$/, "")}. No se publicó nada. ${action}`, r.kind === "rate_limit" ? 429 : 502);
}

async function suggestCategories(token, query, ctx) {
  const r = await api.domainDiscovery(token, query, { fetchImpl: ctx.fetchImpl });
  if (!r.ok) {
    if (r.kind === "rate_limit") await brake(ctx, r.retryAfterMs);
    return [];
  }
  const seen = new Set();
  return (Array.isArray(r.data) ? r.data : [])
    .filter((d) => d && api.isId("category", String(d.category_id || "")) && !seen.has(d.category_id) && seen.add(d.category_id))
    .map((d) => ({ id: String(d.category_id), name: String(d.category_name || d.category_id).slice(0, 120), domain: String(d.domain_name || "").slice(0, 120) }));
}

async function categoryInfo(token, id, ctx) {
  const c = await api.getCategory(token, id, { fetchImpl: ctx.fetchImpl });
  if (!c.ok) return apiFailed(c, ctx, "No se pudo leer la categoría");
  const a = await api.getCategoryAttributes(token, id, { fetchImpl: ctx.fetchImpl });
  if (!a.ok) return apiFailed(a, ctx, "No se pudieron leer las características de la categoría");
  const path = (Array.isArray(c.data?.path_from_root) ? c.data.path_from_root : []).map((p) => String(p?.name || "")).filter(Boolean);
  return {
    ok: true,
    category: { id, name: String(c.data?.name || id).slice(0, 120), path: path.slice(0, -1).join(" › ").slice(0, 300) },
    attributes: categoryAttributes(a.data),
    // La lista del formulario está filtrada y limitada: no sirve para decidir si un ID existe.
    attributeDefinitions: (Array.isArray(a.data) ? a.data : []).map(({ id, name, hierarchy, tags }) => ({
      id, name, hierarchy, variation: !!tags?.allow_variations,
    })),
  };
}

// Qué característica de Mercado Libre separa las publicaciones de cada variante: COLOR si las
// variantes son de color; si no, la de la categoría con el mismo nombre que admita variaciones.
function variationAttribute(units, attributes) {
  const names = [...new Set(units.flatMap((u) => u.names).map((n) => n.trim().toLowerCase()).filter(Boolean))];
  if (!names.length) return "";
  if (names.every((n) => /colou?r/.test(n))) return "COLOR";
  const hit = attributes.find((a) => a.variation && names.includes(a.name.trim().toLowerCase()));
  return hit ? hit.id : "";
}

// ─── Borrador ───────────────────────────────────────────────────────────────

const UNCERTAIN_MS = 30 * 60 * 1000;
const OPEN_LISTING = new Set(["active", "paused", "under_review"]);

// Lo publicado desde acá que todavía no quedó vinculado: no se vuelve a publicar esa variante (sería
// una publicación repetida). Una publicación cerrada o que ya no aparece en Mercado Libre no cuenta;
// un "no se sabe si se creó" frena media hora. Devuelve variantId → { itemId } o { uncertain: true }.
async function pendingPublished(note, now) {
  const out = new Map();
  const entries = Array.isArray(note?.publishedItems) ? note.publishedItems.filter((e) => e && typeof e === "object") : [];
  const ids = entries.map((e) => e.itemId).filter((id) => api.isId("item", String(id || "")));
  const rows = ids.length ? await prisma.mlListing.findMany({ where: { itemId: { in: ids } } }) : [];
  for (const e of entries) {
    const key = e.variantId ?? null;
    if (e.itemId) {
      const mine = rows.filter((r) => r.itemId === e.itemId);
      if (!mine.length || mine.some((r) => OPEN_LISTING.has(r.status))) out.set(key, { itemId: String(e.itemId) });
    } else if (e.uncertainAt && now.getTime() - new Date(e.uncertainAt).getTime() < UNCERTAIN_MS) {
      out.set(key, { uncertain: true, until: new Date(new Date(e.uncertainAt).getTime() + UNCERTAIN_MS) });
    }
  }
  return out;
}

function pendingText(unit, productName) {
  const name = unit.value ? `«${unit.value}»` : `«${productName}»`;
  if (unit.published?.itemId) {
    return `${name} ya se publicó desde acá (${unit.published.itemId}) y falta vincularla: buscala en esta lista y apretá «Es esta». Si la borraste en Mercado Libre, traé las publicaciones de nuevo.`;
  }
  return `Mercado Libre no contestó cuando se publicó ${name} hace un rato: fijate en Mercado Libre si quedó publicada antes de volver a probar (se puede de nuevo en media hora).`;
}

async function loadProduct(productId, now = new Date()) {
  const product = await prisma.product.findUnique({ where: { id: productId }, include: { variants: true } });
  if (!product) return null;
  const [pools, variantCount, note] = await Promise.all([
    prisma.mlPool.findMany({ where: { productId } }),
    prisma.productVariant.count({ where: { productId } }),
    prisma.mlProductNote.findUnique({ where: { productId } }),
  ]);
  const linkedKeys = new Set(pools.map((p) => unitKey(p.productId, p.variantId)));
  const units = unitsOf(product, linkedKeys, variantCount > 0);
  const pending = await pendingPublished(note, now);
  for (const u of units) u.published = pending.get(u.variantId ?? null) || null;
  return { product, units, noActiveVariants: variantCount > 0 && !(product.variants || []).some((v) => v.active !== false) };
}

const nothingToPublish = (loaded) => fail(loaded.noActiveVariants
  ? "El producto tiene variantes, pero ninguna activa: activá las que se venden antes de publicarlo"
  : "Este producto ya está vinculado con Mercado Libre");

async function draft(productIdRaw, { categoryId = null } = {}, rawCtx = {}) {
  const ctx = makeCtx(rawCtx);
  const productId = toId(productIdRaw);
  if (!productId) return fail("Producto inválido");
  if (categoryId != null && !api.isId("category", String(categoryId))) return fail("Categoría inválida");
  const loaded = await loadProduct(productId, ctx.now());
  if (!loaded) return fail("No existe ese producto", 404);
  const { product, units } = loaded;
  if (!units.length) return nothingToPublish(loaded);

  const s = await session(ctx);
  if (!s.ok) return s;
  const categories = await suggestCategories(s.token, product.name, ctx);
  const chosen = categoryId != null ? String(categoryId) : categories[0]?.id || null;
  let category = null;
  let attributes = [];
  if (chosen) {
    const c = await categoryInfo(s.token, chosen, ctx);
    if (!c.ok) return c;
    category = c.category;
    attributes = c.attributes;
    if (!categories.some((x) => x.id === chosen)) categories.unshift({ id: chosen, name: category.name, domain: "" });
  }

  const photos = productPhotos(product);
  const multi = units.length > 1 || !!units[0].value;
  const colors = multi ? units.map((u) => u.value).filter(Boolean) : [];
  const descriptionText = stripHtml(product.description);
  const doubts = [];
  let drafted = null;
  const client = rawCtx.aiClient !== undefined ? rawCtx.aiClient : ai.getClient();
  if (client) {
    const r = await ai.draft({ client, product: { name: product.name, sku: product.sku, descriptionText }, photos: photos.map((p) => p.ml), colors, category, attributes });
    if (r.ok) drafted = r;
    else doubts.push(`La IA no pudo armar el borrador (${r.error}): completalo a mano.`);
  } else {
    doubts.push("La IA no está configurada en el servidor (ANTHROPIC_API_KEY): completá la publicación a mano.");
  }

  const pkg = rules.packageFromProduct(product);
  if (rules.PACKAGE.some((f) => !pkg[f])) doubts.push("La página no tiene todas las medidas o el peso del producto: medí el paquete y completalos.");
  if (units.some((u) => u.names.length > 1)) doubts.push("Las variantes combinan dos características (por ejemplo color y talle): todavía no se pueden publicar desde acá.");
  const variantAttribute = multi ? variationAttribute(units, attributes) : "";
  if (multi && !variantAttribute) doubts.push("Elegí qué característica de Mercado Libre separa las variantes.");
  if (!category) doubts.push("Mercado Libre no propuso una categoría: buscala con otras palabras.");
  for (const u of units) if (u.published) doubts.unshift(pendingText(u, product.name));

  const own = {
    BRAND: "Genérica", MODEL: product.sku || "", ITEM_CONDITION: "Nuevo", VALUE_ADDED_TAX: "21 %", IMPORT_DUTY: "0 %",
    ...(drafted ? drafted.attributes : {}),
    ...pkg,
  };
  const issues = new Map((drafted?.photoIssues || []).map((i) => [i.photo, i.reason]));
  let selected = 0;
  return {
    ok: true,
    draft: {
      productId, name: product.name, sku: product.sku || null, webPrice: product.price, currency: product.currency || "ARS",
      category, categories, variantAttribute,
      attributes: attributes.map((a) => ({ ...a, value: own[a.id] || "" })),
      own: Object.fromEntries(["BRAND", "MODEL", "ITEM_CONDITION", "VALUE_ADDED_TAX", "IMPORT_DUTY", "GTIN", ...rules.PACKAGE].map((k) => [k, own[k] || ""])),
      title: drafted?.title || String(product.name || "").slice(0, rules.TITLE_LIMIT).trim(),
      description: rules.descriptionWith(drafted?.body || descriptionText || product.name),
      units: units.map((u) => ({
        variantId: u.variantId, value: u.value, sku: u.sku, qty: u.qty, unlimited: u.unlimited,
        published: u.published?.itemId || (u.published ? "?" : null),
        include: !u.published && (u.unlimited || (u.qty ?? 0) > 0),
      })),
      photos: photos.map((p, i) => {
        const issue = issues.get(i + 1) || null; // la IA numera las que miró, en el mismo orden
        // Antes: selected < rules.LISTING_PHOTOS. Uno menos: el último lugar es de la placa de IGWT.
        const pick = !issue && selected < rules.PRODUCT_PHOTOS;
        if (pick) selected++;
        return { url: p.url, selected: pick, issue };
      }),
      // La placa de IGWT que va al final de cada publicación (null en una copia sin dirección https)
      trustPhoto: rules.trustPhotoUrl(),
      doubts: [...doubts, ...(drafted?.doubts || [])].slice(0, 25),
      productType: drafted?.productType || null,
      ai: !!drafted,
    },
  };
}

async function categoriesFor(q, rawCtx = {}) {
  const ctx = makeCtx(rawCtx);
  const text = String(q || "").trim();
  if (text.length < 2) return { ok: true, categories: [] };
  const s = await session(ctx);
  if (!s.ok) return s;
  return { ok: true, categories: await suggestCategories(s.token, text, ctx) };
}

async function fees(priceRaw, categoryRaw, rawCtx = {}) {
  const ctx = makeCtx(rawCtx);
  const price = Number(priceRaw);
  const categoryId = String(categoryRaw || "");
  if (!(Number.isFinite(price) && price >= 1 && price <= 1e8)) return fail("Precio inválido");
  if (!api.isId("category", categoryId)) return fail("Categoría inválida");
  const s = await session(ctx);
  if (!s.ok) return s;
  const r = await api.listingPrices(s.token, price, categoryId, { fetchImpl: ctx.fetchImpl });
  if (!r.ok) return apiFailed(r, ctx, "No se pudo consultar la comisión");
  const data = Array.isArray(r.data) ? r.data.find((x) => x?.listing_type_id === "gold_special") || r.data[0] : r.data;
  const fee = Number(data?.sale_fee_amount);
  if (!Number.isFinite(fee) || fee < 0) return fail("Mercado Libre no informó la comisión", 502);
  const details = data?.sale_fee_details || {};
  const percent = Number(details.percentage_fee);
  const fixed = Number(details.fixed_fee);
  return {
    ok: true, price, fee: Math.round(fee * 100) / 100,
    percent: Number.isFinite(percent) ? percent : null, fixed: Number.isFinite(fixed) ? fixed : null,
    net: Math.round((price - fee) * 100) / 100,
  };
}

// ─── Publicar ───────────────────────────────────────────────────────────────

function parsePayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("Datos inválidos");
  const str = (v, max) => (typeof v === "string" && v.length <= max && !v.includes("\u0000") ? v.trim() : null);
  const title = str(raw.title, 200);
  const description = str(raw.description, 15000);
  const category = str(raw.category, 20);
  if (title === null || description === null || category === null) return fail("Revisá el título, la descripción y la categoría");
  // Como texto: con la cuenta en decimales, 19.99 × 100 no da justo 1999.
  const priceText = String(raw.price ?? "").trim().replace(",", ".");
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(priceText)) return fail("El precio tiene que ser un número con hasta dos decimales");
  const price = Number(priceText);

  const attrsIn = raw.attributes && typeof raw.attributes === "object" && !Array.isArray(raw.attributes) ? raw.attributes : null;
  if (!attrsIn || Object.keys(attrsIn).length > 100) return fail("Revisá las características");
  const attributes = {};
  for (const [k, v] of Object.entries(attrsIn)) {
    if (!/^[A-Z][A-Z0-9_]{0,79}$/.test(k)) return fail("Hay una característica con un nombre inválido");
    const value = v == null ? "" : str(String(v), 250);
    if (value === null) return fail(`Revisá la característica ${k}`);
    if (value) attributes[k] = value;
  }
  // El código de barras va en GTIN. Si se escribieron números en "por qué no tiene", son el código.
  const typed = String(attributes.EMPTY_GTIN_REASON || "").replace(/\s/g, "");
  if (/^\d{8,14}$/.test(typed) && !attributes.GTIN) attributes.GTIN = typed;
  if (attributes.GTIN) delete attributes.EMPTY_GTIN_REASON;
  delete attributes.SELLER_SKU; // lo arma el servidor

  const variantAttribute = raw.variantAttribute == null || raw.variantAttribute === "" ? "" : String(raw.variantAttribute);
  if (variantAttribute && !/^[A-Z][A-Z0-9_]{0,79}$/.test(variantAttribute)) return fail("Revisá la característica de las variantes");

  if (!Array.isArray(raw.units) || raw.units.length > rules.VARIANT_LIMIT) return fail("Revisá las variantes");
  const units = [];
  for (const u of raw.units) {
    if (!u || typeof u !== "object") return fail("Revisá las variantes");
    const variantId = u.variantId == null ? null : toId(u.variantId);
    if (u.variantId != null && !variantId) return fail("Revisá las variantes");
    const qty = u.qty == null || u.qty === "" ? null : Number(u.qty);
    if (qty !== null && !(Number.isInteger(qty) && qty >= 0 && qty <= 99999)) return fail("El stock tiene que ser un entero");
    units.push({ variantId, qty });
  }
  if (new Set(units.map((u) => u.variantId)).size !== units.length) return fail("Hay una variante repetida");

  if (!Array.isArray(raw.photos) || raw.photos.length > rules.LISTING_PHOTOS + 5 || !raw.photos.every((p) => typeof p === "string" && p.length <= 600)) {
    return fail("Revisá las fotos");
  }
  const checks = raw.checks && typeof raw.checks === "object" ? raw.checks : {};
  return {
    ok: true, title, description, category, price, attributes, variantAttribute, units,
    photos: [...new Set(raw.photos)],
    checks: { facts: checks.facts === true, photos: checks.photos === true, package: checks.package === true },
  };
}

const publishing = new Set();

/**
 * Publica. Devuelve { ok, items: [{ itemId, permalink, value, linked, active }], warnings, error? }:
 * error con ok true es que se publicó una parte (por ejemplo, 2 de 3 colores) y hay que mirar el resto.
 */
async function publish(productIdRaw, payload, actor, rawCtx = {}) {
  const productId = toId(productIdRaw);
  if (!productId) return fail("Producto inválido");
  if (publishing.has(productId)) return fail("Este producto ya se está publicando", 409);
  publishing.add(productId);
  try {
    return await publishOne(productId, payload, actor, rawCtx);
  } finally {
    publishing.delete(productId);
  }
}

async function publishOne(productId, payload, actor, rawCtx) {
  const ctx = makeCtx(rawCtx);
  const p = parsePayload(payload);
  if (!p.ok) return p;
  const loaded = await loadProduct(productId, ctx.now());
  if (!loaded) return fail("No existe ese producto", 404);
  const { product, units: open } = loaded;
  if (!open.length) return nothingToPublish(loaded);

  // Las variantes que se publican: solo las que faltan, con el stock de la página de AHORA (para las de
  // stock ilimitado, el que se escribió).
  const chosen = [];
  for (const u of p.units) {
    const unit = open.find((x) => x.variantId === u.variantId);
    if (!unit) return fail("Una de las variantes ya no existe o ya está en Mercado Libre: volvé a abrir la ventana", 409);
    if (unit.published) return fail(pendingText(unit, product.name), 409);
    if (unit.names.length > 1) return fail("Las variantes combinan dos características (por ejemplo color y talle): todavía no se pueden publicar desde acá");
    const qty = unit.unlimited ? u.qty : unit.qty;
    chosen.push({ ...unit, qty });
  }
  const multi = chosen.length > 1 || (chosen.length === 1 && !!chosen[0].value);
  if (multi && !p.variantAttribute) return fail("Elegí qué característica de Mercado Libre separa las variantes");

  const photos = productPhotos(product);
  const byUrl = new Map(photos.map((ph) => [ph.url, ph]));
  if (p.photos.some((u) => !byUrl.has(u))) return fail("Solo se pueden publicar fotos del producto");
  const pictures = p.photos.map((u) => byUrl.get(u).ml);

  const problems = rules.publishProblems({
    title: p.title, category: p.category, price: p.price, description: p.description, attributes: p.attributes,
    units: chosen.map((u) => ({ value: u.value, qty: u.qty })), photos: pictures, checks: p.checks,
    productName: product.name, sku: product.sku,
  });
  if (problems.length) return fail(problems[0], 400, { problems });

  const s = await session(ctx);
  if (!s.ok) return s;
  const me = await api.getMe(s.token, { fetchImpl: ctx.fetchImpl });
  if (!me.ok) return apiFailed(me, ctx, "No se pudo comprobar la cuenta de Mercado Libre");
  if (String(me.data?.id ?? "") !== String(ctx.cfg.expectedUserId || "") || !ctx.cfg.expectedUserId) {
    return fail("El acceso a Mercado Libre no es de la cuenta de la tienda: no se publicó nada", 403);
  }

  const parts = rules.listingParts({ sku: product.sku, attributes: p.attributes, units: chosen, variantAttribute: p.variantAttribute || "COLOR" });
  // Las fotos del producto y, al final, la placa de IGWT (01/12/2026). Antes: solo pictures.
  const trust = rules.trustPhotoUrl();
  const withTrust = trust ? [...pictures, trust] : pictures;
  const bodies = parts.map((part) => rules.itemBody({ title: p.title, category: p.category, price: p.price, qty: part.qty, pictures: withTrust, attributes: part.attributes }));
  const named = (part) => (part.value ? ` «${part.value}»` : "");

  // ¿Ya hay en la cuenta una publicación con ese SKU que no esté vinculada con otro producto? Entonces
  // es este mismo producto publicado antes (desde acá, desde el publicador o a mano): se vincula, no se
  // publica otra.
  for (const part of parts) {
    const sku = part.attributes.SELLER_SKU;
    if (!sku) continue;
    const r = await api.searchBySku(s.token, String(s.account.mlUserId || ""), sku, { fetchImpl: ctx.fetchImpl });
    if (!r.ok) {
      if (r.kind === "rate_limit") await brake(ctx, r.retryAfterMs);
      return fail("No se pudo comprobar si ya está publicado en Mercado Libre. No se publicó nada: probá de nuevo en un rato.", 503);
    }
    const found = (Array.isArray(r.data?.results) ? r.data.results : []).map(String).filter((id) => api.isId("item", id));
    if (!found.length) continue;
    const rows = await prisma.mlListing.findMany({ where: { itemId: { in: found } } });
    const poolIds = [...new Set(rows.map((x) => x.poolId).filter(Boolean))];
    const linked = new Set(poolIds.length ? (await prisma.mlPool.findMany({ where: { id: { in: poolIds }, productId: { not: null } } })).map((x) => x.id) : []);
    const free = found.filter((id) => !rows.some((x) => x.itemId === id && linked.has(x.poolId)));
    if (free.length) {
      return fail(`Ya hay en Mercado Libre una publicación con el SKU ${sku}${named(part)} (${free.slice(0, 3).join(", ")}): si es este producto, traé las publicaciones y vinculala con «Es esta» en vez de publicar otra.`, 409);
    }
  }

  // Primero se prueban todas: si Mercado Libre rechaza una, no se crea ninguna. Con solo avisos
  // responde 400 igual; eso no frena.
  for (let i = 0; i < parts.length; i++) {
    const result = await validateListing(s.token, bodies[i], parts[i].value, ctx);
    if (!result.ok) return fail(result.error, result.status, result.problems ? { problems: result.problems } : {});
  }

  const created = [];
  const items = [];
  const warnings = [];
  let error = null;
  try {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      let r = await api.createItem(s.token, bodies[i], { fetchImpl: ctx.fetchImpl });
      // 401: el token venció en el medio. Seguro que no se creó: se renueva una vez y se reintenta
      // (revisión del 30/11/2026; antes quedaba como "no se sabe si se creó" y frenaba media hora).
      if (!r.ok && r.kind === "auth") {
        const again = await getAccessToken({ now: ctx.now, cfg: ctx.cfg, fetchImpl: ctx.fetchImpl, force: true });
        if (again.ok) {
          s.token = again.token;
          r = await api.createItem(s.token, bodies[i], { fetchImpl: ctx.fetchImpl });
        }
      }
      if (!r.ok || !api.isId("item", String(r.data?.id || ""))) {
        const rej = r.ok ? null : rules.rejection(r);
        const done = created.length ? `Quedaron publicadas ${created.length} de ${parts.length}. ` : "No se publicó nada. ";
        if (rej) {
          error = `Mercado Libre rechazó la publicación${named(part)}. ${done}${rej.reasons.join(" | ")}`;
        } else if (!r.ok && (r.kind === "auth" || r.kind === "forbidden")) {
          // Sin permiso (401 que no se arregló renovando, o 403): Mercado Libre no creó nada. No se anota
          // como dudosa, así se puede volver a publicar apenas se arregle la conexión.
          error = `Mercado Libre no dejó publicar${named(part)} (${r.status}: sin permiso). ${done}Revisá la conexión con Mercado Libre y probá de nuevo.`;
        } else {
          error = `No se sabe si la publicación${named(part)} se creó (Mercado Libre no respondió bien). ${done}Revisá en Mercado Libre antes de volver a publicar.`;
          await saveNote(productId, actor, [{ itemId: null, variantId: part.unit.variantId, value: part.value, uncertainAt: ctx.now().toISOString() }], ctx);
        }
        if (!r.ok && r.kind === "rate_limit") await brake(ctx, r.retryAfterMs);
        break;
      }
      const item = r.data;
      created.push({ part, item });
      // Queda anotado enseguida: si algo se corta después, esta variante no se vuelve a publicar.
      await saveNote(productId, actor, [{ itemId: item.id, variantId: part.unit.variantId, value: part.value, at: ctx.now().toISOString() }], ctx);
      const d = await api.setDescription(s.token, item.id, p.description, { fetchImpl: ctx.fetchImpl });
      if (!d.ok) warnings.push(`No se cargó la descripción de ${item.id}${named(part)}: cargala a mano en Mercado Libre.`);
    }
    if (!created.length) return fail(error || "No se publicó nada", 502);

    // Guardar cada publicación con su pozo, vincularla con su producto o variante y empezar a compartir
    // el stock.
    for (const { part, item } of created) {
      const entry = { itemId: item.id, permalink: safePermalink(item.permalink), value: part.value, linked: false, active: false };
      items.push(entry);
      const fresh = await api.getItem(s.token, item.id, { fetchImpl: ctx.fetchImpl });
      const json = fresh.ok && String(fresh.data?.seller_id) === String(s.account.mlUserId) ? fresh.data : { ...item, seller_id: s.account.mlUserId };
      const rows = await saveItem(json, ctx);
      if (!json.user_product_id) {
        warnings.push(`${item.id}${named(part)} quedó publicada; Mercado Libre todavía no la agrupó: en unos minutos traé las publicaciones y vinculala con «Es esta».`);
        continue;
      }
      const poolId = rows[0]?.poolId;
      const link = poolId ? await mlPools.linkPool(poolId, { productId, variantId: part.unit.variantId }, actor) : { ok: false, error: "sin pozo" };
      if (!link.ok) {
        warnings.push(`${item.id}${named(part)} quedó publicada pero no se pudo vincular (${link.error}): vinculala desde la pestaña Publicaciones.`);
        continue;
      }
      entry.linked = true;
      const act = await mlPools.activatePool(poolId, { choice: "web" }, actor, rawCtx);
      if (act.ok) entry.active = true;
      else warnings.push(`${item.id}${named(part)} quedó vinculada, pero no se pudo activar todavía (${act.error}): activala desde la pestaña Publicaciones.`);
    }
  } catch (err) {
    console.error("[mercadolibre] publicar:", err);
    if (!created.length) return fail("Error inesperado al publicar: revisá en Mercado Libre antes de volver a probar", 500);
    error = `Algo falló después de publicar ${created.map((c) => c.item.id).join(", ")}: revisá la lista y la pestaña Publicaciones antes de volver a probar.`;
  }
  for (const { part, item } of created) {
    if (!items.some((x) => x.itemId === item.id)) items.push({ itemId: item.id, permalink: safePermalink(item.permalink), value: part.value, linked: false, active: false });
  }
  return { ok: true, items, warnings, error, mode: s.account.mode };
}

function safePermalink(value) {
  try {
    const u = new URL(String(value || ""));
    return u.protocol === "https:" && /(^|\.)mercadolibre\.com\.ar$/i.test(u.hostname) ? u.toString() : null;
  } catch {
    return null;
  }
}

// Queda anotado qué se publicó y quién, a medida que se crea (si algo se corta, queda el rastro y la
// variante no se vuelve a publicar). Se suma a lo anotado antes: cada variante, su última publicación.
async function saveNote(productId, actor, entries, ctx) {
  const note = await prisma.mlProductNote.findUnique({ where: { productId } });
  const prev = Array.isArray(note?.publishedItems) ? note.publishedItems.filter((e) => e && typeof e === "object") : [];
  const keys = new Set(entries.map((e) => e.variantId ?? null));
  const publishedItems = [...prev.filter((e) => !keys.has(e.variantId ?? null)), ...entries].slice(-50);
  const data = { publishedAt: ctx.now(), publishedBy: actor ? String(actor).slice(0, 120) : null, publishedItems };
  await prisma.mlProductNote.upsert({ where: { productId }, update: data, create: { productId, dismissed: [], ...data } });
}

module.exports = { draft, fees, categoriesFor, publish, parsePayload, productPhotos, unitsOf, categoryAttributes, variationAttribute, stripHtml, session, suggestCategories, categoryInfo, apiFailed, validateListing, safePermalink };
