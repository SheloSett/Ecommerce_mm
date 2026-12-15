// Publicar una ficha del publicador en los dos canales (01/12/2026). Pedido del dueño: el publicador de
// trastienda en la tienda, y que la web y Mercado Libre queden parejos, siempre avisándole. La pantalla muestra
// antes qué va a pasar (preview) y la persona confirma; recién ahí:
//
//   1. Mercado Libre, sin crear nada: la cuenta es la de la tienda, y Mercado Libre acepta TODAS las
//      publicaciones (/items/validate). Si rechaza una, no se crea nada en ningún lado (ni en la web). La que ya
//      está en Mercado Libre con ese SKU no se publica otra vez: se sigue con la web y se avisa (pedido del
//      dueño: "si existe en ML, que no lo publique ahí pero sí en la página de IGWT").
//   2. La web: el producto (con sus colores como variantes), o el que ya tenía ese SKU (avisado en el preview).
//   3. Mercado Libre: una publicación por variante, como trastienda (family_name, fotos propias + comunes, la
//      placa de IGWT al final, condición, características de varios valores, días de preparación), su
//      descripción, y cada una vinculada con su producto o variante de la web y compartiendo el stock.
//
// Estados de la ficha: publishing (en curso: nadie la toca), published, partial (algo se creó y algo falló:
// se revisa a mano) o vuelve a draft si no se creó nada. Lo que salió queda en ficha.result.
const prisma = require("../../lib/prisma");
const rules = require("./rules");
const fichas = require("./fichas");
const mlFamily = require("./mlFamily");
const api = require("../ml/mlApi");
const mlRules = require("../ml/mlPublishRules");
const mlPublish = require("../ml/mlPublish");
const mlPools = require("../ml/mlPools");
const { saveItem } = require("../ml/mlListings");
const { webDescription } = require("../ml/mlToWeb");
const { getAccessToken } = require("../ml/mlAuth");
const { makeCtx, brake } = require("../ml/mlSync");
const stock = require("../stock.service");

const { Problem } = rules;

// Foto de la ficha para la web: cuadrada con fondo blanco, como las del alta de siempre (PRODUCT_EAGER).
function squareUrl(url) {
  const m = String(url || "").match(/^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.*)$/);
  return m ? `${m[1]}c_pad,w_1200,h_1200,b_white,q_auto,f_webp/${m[2]}` : url;
}

// Texto plano → HTML simple para la ficha de la web (igual que frontend/utils/plainToHtml.js).
function plainToHtml(text) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const out = [];
  let para = [];
  let list = null;
  const flushPara = () => { if (para.length) { out.push(`<p>${para.map(esc).join("<br>")}</p>`); para = []; } };
  const flushList = () => { if (list) { out.push(`<ul>${list.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`); list = null; } };
  for (const raw of String(text || "").replace(/\r/g, "").split("\n")) {
    const line = raw.trim();
    if (!line) { flushPara(); flushList(); continue; }
    const item = line.match(/^[-•*]\s+(.*)$/);
    if (item) { flushPara(); (list ||= []).push(item[1]); continue; }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return out.join("");
}

const ATTRIBUTE_NAMES = { COLOR: "Color", SIZE: "Talle", MAIN_COLOR: "Color" };

// El cuerpo de una publicación, como trastienda (ml.publicacion_desde_fila).
function itemBody(part, data, specs, axisDefinition) {
  const condition = { Nuevo: "new", Usado: "used" }[data.attributes?.ITEM_CONDITION];
  const specById = new Map(specs.map((a) => [a.id, a]));
  const attributes = [];
  for (const [id, value] of Object.entries(part.attributes)) {
    if (value === "" || value == null) continue;
    const spec = specById.get(id);
    const unit = spec?.defaultUnit || (["VALUE_ADDED_TAX", "IMPORT_DUTY"].includes(id) ? "%" : null);
    const mlValue = mlRules.mlPackageValue(id, value);
    const parts = spec?.multiple ? rules.several(mlValue) : [mlValue];
    const names = parts.map((part) => {
      const number = String(part).trim();
      return unit && /^[+-]?\d+(?:[.,]\d+)?$/.test(number) ? number.replace(",", ".") + " " + unit : String(part);
    });
    const key = axisDefinition && id === (data.variant_attribute || "COLOR") ? axisDefinition : { id };
    if (names.length) attributes.push(names.length > 1 ? { ...key, values: names.map((name) => ({ name })) } : { ...key, value_name: names[0] });
  }
  const trust = mlRules.trustPhotoUrl();
  const body = {
    family_name: data.title,
    category_id: data.category,
    price: part.price,
    currency_id: "ARS",
    available_quantity: part.stock,
    buying_mode: "buy_it_now",
    listing_type_id: "gold_special",
    pictures: [...part.photos.map((p) => mlRules.jpgUrl(p.url)), ...(trust ? [trust] : [])].map((source) => ({ source })),
    attributes,
    // Política comercial fija: sin envío gratis, con retiro en persona.
    shipping: { local_pick_up: true, free_shipping: false },
  };
  if (condition) body.condition = condition;
  if (data.prep_days) body.sale_terms = [{ id: "MANUFACTURING_TIME", value_name: `${data.prep_days} días` }];
  return body;
}

/** Qué va a pasar si se publica, para la ventana de confirmación (no toca nada). */
async function preview(id, rawCtx = {}) {
  const f = await fichas.loadFicha(id);
  const j = fichas.fichaJson(f);
  const d = f.data;
  const ch = d.channels || { ml: true, web: true };
  const supplier = await fichas.selectedSupplier(d);
  const parts = ch.ml !== false ? rules.listings(d, j.photos, f.sku) : [];
  // Con productId: la web ya se creó en un intento anterior (ver reopen) y se vuelve a usar ese producto
  const existing = ch.web === false ? null
    : (f.productId && await prisma.product.findUnique({ where: { id: f.productId }, select: { id: true, name: true } }))
      || await prisma.product.findFirst({ where: { sku: { equals: f.sku, mode: "insensitive" } }, select: { id: true, name: true } });
  let mlMode = null;
  const inMl = new Map(); // SKU en mayúsculas → publicación que ya está en Mercado Libre (lo último que se trajo)
  if (ch.ml !== false) {
    const account = await prisma.mlAccount.findFirst({ select: { status: true, mode: true } });
    mlMode = account?.status === "CONECTADA" ? account.mode : "DESCONECTADA";
    const skus = parts.map((p) => p.attributes.SELLER_SKU).filter(Boolean);
    const rows = skus.length ? await prisma.mlListing.findMany({
      where: { status: { in: ["active", "paused"] }, OR: skus.map((sku) => ({ sku: { equals: sku, mode: "insensitive" } })) },
      select: { itemId: true, permalink: true, status: true, sku: true },
    }) : [];
    for (const r of rows) if (!inMl.has(r.sku.toUpperCase())) inMl.set(r.sku.toUpperCase(), { itemId: r.itemId, permalink: r.permalink, status: r.status });
  }
  return {
    sku: f.sku, title: d.title, problems: j.problems, channels: ch, mlMode,
    possibleMl: ch.ml !== false ? (await fichas.possibleDuplicates(f.sku)).filter((item) => ![...inMl.values()].some((known) => known.itemId === item.itemId)) : [],
    listings: parts.map((p) => ({ value: p.value, price: p.price, stock: p.stock, photos: p.photos.length, existing: inMl.get(String(p.attributes.SELLER_SKU || "").toUpperCase()) || null })),
    web: ch.web !== false ? { existing, supplier, price: d.web?.price || 0, wholesalePrice: d.web?.wholesalePrice || 0, visibility: d.web?.visibility || "AMBOS", active: d.web?.active !== false } : null,
  };
}

// Las categorías de la web de la ficha (varias desde el 11/12/2026). Una ficha guardada antes trae una sola, categoryId.
function webCategoryIds(w) {
  const list = Array.isArray(w?.categoryIds) ? w.categoryIds : w?.categoryId ? [w.categoryId] : [];
  return [...new Set(list.filter((id) => Number.isInteger(id) && id > 0))];
}

// Crea el producto de la web desde la ficha (con sus variantes). Devuelve { productId, units: Map(value → variantId|null) }.
async function createWebProduct(f, photos, actor) {
  const { generateUniqueProductSlug } = require("../../controllers/product.controller");
  const d = f.data;
  const w = d.web || {};
  const visible = rules.shown(d, photos);
  const name = d.title.trim().toUpperCase().slice(0, 200);
  const weightG = mlRules.packageMeasure(d.attributes?.SELLER_PACKAGE_WEIGHT, "g");
  const categoryIds = webCategoryIds(w);
  const product = await prisma.product.create({
    data: {
      name,
      slug: await generateUniqueProductSlug(name),
      description: plainToHtml(webDescription(d.description)) || null,
      price: w.price || w.wholesalePrice,
      cost: w.cost || null,
      supplierId: w.supplierId || null,
      currency: "ARS",
      ivaRate: 21,
      wholesalePrice: w.wholesalePrice || w.price,
      minQuantity: 1,
      stock: d.variants?.length ? 0 : d.stock,
      sku: f.sku,
      weight: weightG ? weightG / 1000 : null,
      length: mlRules.packageMeasure(d.attributes?.SELLER_PACKAGE_LENGTH, "cm"),
      width: mlRules.packageMeasure(d.attributes?.SELLER_PACKAGE_WIDTH, "cm"),
      height: mlRules.packageMeasure(d.attributes?.SELLER_PACKAGE_HEIGHT, "cm"),
      visibility: ["AMBOS", "MINORISTA", "MAYORISTA"].includes(w.visibility) ? w.visibility : "AMBOS",
      // Oculto en la web = despublicado a mano (que lo agotado no lo vuelva a publicar solo)
      ...(w.active === false ? { active: false, hiddenByAdmin: true } : {}),
      // Antes: w.categoryId ? { connect: [{ id: w.categoryId }] } (una sola)
      categories: categoryIds.length ? { connect: categoryIds.map((id) => ({ id })) } : undefined,
      images: visible.map((p) => squareUrl(p.url)),
    },
  });
  const units = new Map();
  if (!d.variants?.length) {
    if (product.stock > 0) await stock.recordInitial({ productId: product.id, stock: product.stock, actor, note: `Publicador: ficha ${f.sku}` }).catch(() => {});
    units.set("", null);
    return { productId: product.id, units };
  }
  const attrName = ATTRIBUTE_NAMES[d.variant_attribute || "COLOR"] || "Color";
  await prisma.productAttribute.create({
    data: { productId: product.id, name: attrName, values: { create: d.variants.map((v, i) => ({ value: v.value, position: i })) } },
  });
  for (const v of d.variants) {
    const own = visible.filter((p) => v.photos.includes(p.id)).map((p) => squareUrl(p.url));
    const variant = await prisma.productVariant.create({
      data: {
        productId: product.id, combination: [{ name: attrName, value: v.value }], stock: v.stock,
        sku: `${f.sku}-${rules.variantCode(v.value)}`.slice(0, 60), price: v.price || null, images: own, image: own[0] || null,
      },
    });
    if (v.stock > 0) await stock.recordInitial({ productId: product.id, variantId: variant.id, stock: v.stock, actor, note: `Publicador: ficha ${f.sku}` }).catch(() => {});
    units.set(v.value, variant.id);
  }
  return { productId: product.id, units };
}

// Las variantes de un producto que ya estaba en la web, por nombre (para vincular cada color).
async function unitsOfExisting(productId, d) {
  const units = new Map();
  if (!d.variants?.length) { units.set("", null); return units; }
  const variants = await prisma.productVariant.findMany({ where: { productId, active: true } });
  for (const v of d.variants) {
    const hit = variants.find((x) => (Array.isArray(x.combination) ? x.combination : []).some((c) => String(c?.value || "").toLowerCase() === v.value.toLowerCase()));
    units.set(v.value, hit ? hit.id : undefined);
  }
  return units;
}

function familyEntries(items, already, axis) {
  return [...already.map(({ itemIds, value }) => {
    if (itemIds.length !== 1) throw new Problem(`Hay varias publicaciones para «${value}». Revisalas en Mercado Libre.`, 409);
    return { itemId: itemIds[0], value, axis };
  }), ...items.map(({ itemId, value }) => ({ itemId, value, axis }))];
}

async function publishedFamily(id, rawCtx = {}) {
  const f = await fichas.loadFicha(id);
  const entries = familyEntries(f.result?.items || [], f.result?.alreadyInMl || [], f.data.variant_attribute || "COLOR");
  if (entries.length < 2 || entries.length !== f.data.variants?.length) throw new Problem("Faltan variantes publicadas para comprobar la ficha.");
  const ctx = makeCtx(rawCtx);
  const s = await mlPublish.session(ctx);
  if (!s.ok) throw new Problem(s.error, s.status || 400);
  const family = await mlFamily.commonFamily(entries, s, ctx);
  return { permalink: family.permalink };
}

/** Publicar: { version }. La persona ya confirmó en la pantalla. */
async function publish(id, { version } = {}, actor, rawCtx = {}) {
  const ctx = makeCtx(rawCtx);
  const f = await fichas.loadFicha(id);
  if (f.state !== "draft") throw new Problem(f.state === "publishing" ? "Ya se está publicando." : "Esta ficha ya se publicó.", 409);
  if (Number(version) !== f.version) throw new Problem("La ficha cambió o ya fue enviada. Recargá la página.", 409);
  const photos = f.photos.map((p) => ({ id: p.id, url: p.url }));
  const d = f.data;
  const problems = rules.publishProblems(d, photos);
  if (problems.length) throw Object.assign(new Problem(problems.join(" ")), { problems });
  const ch = d.channels || { ml: true, web: true };
  const toMl = ch.ml !== false;
  const toWeb = ch.web !== false;
  const supplier = await fichas.selectedSupplier(d);

  // 1. Mercado Libre, sin crear nada todavía.
  let s = null;
  const parts = [];
  const already = []; // las que ya estaban en Mercado Libre con ese SKU: no se publican otra vez
  const grouped = toMl && d.variants?.length > 1;
  const axis = d.variant_attribute || "COLOR";
  let family = null;
  const pictureCache = new Map();
  let bodies = [];
  if (toMl) {
    s = await mlPublish.session(ctx);
    if (!s.ok) throw new Problem(s.error, s.status || 400);
    const me = await api.getMe(s.token, { fetchImpl: ctx.fetchImpl });
    if (!me.ok || String(me.data?.id ?? "") !== String(ctx.cfg.expectedUserId || "") || !ctx.cfg.expectedUserId) {
      throw new Problem("El acceso a Mercado Libre no es de la cuenta de la tienda: no se publicó nada.", 403);
    }
    const info = await fichas.categoryInfo(d.category, rawCtx);
    const axisDefinition = d.variants?.length ? mlFamily.variantAxis(axis, info.attributeDefinitions) : null;
    for (const part of rules.listings(d, photos, f.sku)) {
      const found = await api.searchBySku(s.token, s.account.mlUserId, part.attributes.SELLER_SKU, { fetchImpl: ctx.fetchImpl });
      if (!found.ok) throw new Problem("No se pudo consultar a Mercado Libre si ya está publicado. No se publicó nada; probá de nuevo.", 503);
      const ids = Array.isArray(found.data?.results) ? found.data.results.map(String).filter((x) => api.isId("item", x)) : [];
      if (ids.length) already.push({ value: part.value, sku: part.attributes.SELLER_SKU, itemIds: ids.slice(0, 3) });
      else parts.push(part);
    }
    if (!parts.length && !toWeb) {
      throw new Problem(`Ya está publicado en Mercado Libre (${already.flatMap((a) => a.itemIds).join(", ")}) y no elegiste la web: no hay nada para publicar.`, 409);
    }
    if (grouped && already.length) {
      family = await mlFamily.commonFamily(familyEntries([], already, axis), s, ctx);
    }
    bodies = parts.map((p) => itemBody(p, d, info.attributes, axisDefinition));
    // Si ya existe una familia, comprobar sus ejes antes de tocar la web o crear otra variante.
    if (family) for (const body of bodies) await mlFamily.checkVariant({ family, axis, body, session: s, ctx });
    for (let i = 0; i < parts.length; i++) {
      const r = await mlPublish.validateListing(s.token, bodies[i], parts[i].value, ctx);
      if (r.ok) continue;
      if (!r.problems) throw new Problem(r.error, r.status);
      const fieldErrors = {};
      for (const cause of r.causes) {
        if (cause?.type !== "error" || !cause.message) continue;
        const refs = Array.isArray(cause.references) ? cause.references : [];
        const tokens = [cause.message, ...refs].join(" ").match(/[A-Za-z][A-Za-z0-9_]*/g) || [];
        const indexed = refs.map((ref) => String(ref).match(/attributes\[(\d+)\]/)?.[1])
          .filter((index) => index !== undefined).map((index) => bodies[i].attributes[index]?.id);
        const quoted = [...cause.message.matchAll(/["'«“]([^"'»”]+)["'»”]/g)].map((m) => m[1].toLowerCase());
        for (const spec of info.attributes) {
          if (indexed.length ? indexed.includes(spec.id) : tokens.includes(spec.id) || quoted.includes(spec.name.toLowerCase())) {
            fieldErrors[spec.id] = mlRules.translate(cause.message);
          }
        }
      }
      throw Object.assign(new Problem(r.error, r.status), { problems: r.problems, fieldErrors });
    }
  }

  // Reservar la ficha: nadie la toca mientras se publica.
  const claim = await prisma.pubFicha.updateMany({ where: { id: f.id, version: f.version, state: "draft" }, data: { state: "publishing", updatedBy: actor || null } });
  if (claim.count !== 1) throw new Problem("La ficha cambió o ya fue enviada. Recargá la página.", 409);

  const result = { items: [], productId: f.productId || null, webCreated: false, warnings: [], message: "", at: new Date().toISOString(), by: actor || null, alreadyInMl: already };
  for (const a of already) {
    result.warnings.push(`${a.value ? `«${a.value}» ya` : "Ya"} estaba en Mercado Libre con el SKU ${a.sku} (${a.itemIds.join(", ")}): no se publicó otra vez ahí.${toWeb ? " Para que comparta el stock con la web, vinculala desde Productos → Mercado Libre." : ""}`);
  }
  let created = 0;
  let uncertain = false;
  try {
    // 2. La web.
    let units = new Map([["", null]]);
    if (toWeb) {
      // El de un intento anterior (si todavía existe) o el que tenga ese SKU
      const existing = (result.productId && await prisma.product.findUnique({ where: { id: result.productId }, select: { id: true } }))
        || await prisma.product.findFirst({ where: { sku: { equals: f.sku, mode: "insensitive" } }, select: { id: true } });
      if (existing) {
        result.productId = existing.id;
        // Una elección explícita se aplica también al producto reutilizado; vacío conserva el actual.
        if (supplier) await prisma.product.update({ where: { id: existing.id }, data: { supplierId: supplier.id } });
        units = await unitsOfExisting(existing.id, d);
        result.warnings.push("Ese SKU ya estaba en la web: se usó ese producto (no se creó otro).");
      } else {
        const web = await createWebProduct(f, photos, actor);
        result.productId = web.productId;
        result.webCreated = true;
        units = web.units;
      }
      await prisma.pubFicha.update({ where: { id: f.id }, data: { productId: result.productId } });
    }

    // 3. Mercado Libre: crear, describir, vincular.
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const named = part.value ? ` «${part.value}»` : "";
      const inFamily = grouped && !!family;
      let r = inFamily ? await mlFamily.addVariant({
        family, axis, body: bodies[i], session: s, ctx, pictures: pictureCache,
        recordProduct: async (userProductId) => {
          (result.familyVariants ||= []).push({ value: part.value, userProductId });
          await prisma.pubFicha.update({ where: { id: f.id }, data: { result } });
        },
      }) : await api.createItem(s.token, bodies[i], { fetchImpl: ctx.fetchImpl });
      if (!inFamily && !r.ok && r.kind === "auth") {
        const again = await getAccessToken({ now: ctx.now, cfg: ctx.cfg, fetchImpl: ctx.fetchImpl, force: true });
        if (again.ok) { s.token = again.token; r = await api.createItem(s.token, bodies[i], { fetchImpl: ctx.fetchImpl }); }
      }
      if (!r.ok || !api.isId("item", String(r.data?.id || ""))) {
        const rej = r.ok ? null : mlRules.rejection(r);
        const why = rej ? rej.reasons.join(" | ") : (r.ok ? "respuesta rara" : r.message);
        result.message = `${created ? `Quedaron publicadas ${created} de ${parts.length}. ` : "No se publicó nada en Mercado Libre. "}Mercado Libre no aceptó la publicación${named}: ${why}`;
        if (!rej && !(r.kind === "auth" || r.kind === "forbidden")) {
          uncertain = true;
          result.message += " (no se sabe si llegó a crearse: revisá en Mercado Libre antes de volver a probar)";
        }
        if (r.kind === "rate_limit") await brake(ctx, r.retryAfterMs);
        break;
      }
      created++;
      const item = r.data;
      // Mercado Libre no siempre devuelve el link al crear (01/12/2026: quedó null y el dueño no tuvo link): si falta,
      // el de siempre, que redirige a la publicación.
      const entry = { itemId: item.id, permalink: mlPublish.safePermalink(item.permalink) || `https://articulo.mercadolibre.com.ar/MLA-${String(item.id).slice(3)}`, value: part.value, linked: false, active: false };
      result.items.push(entry);
      await prisma.pubFicha.update({ where: { id: f.id }, data: { result } }); // anotado al momento
      if (inFamily) {
        const expected = result.familyVariants.at(-1).userProductId;
        if (item.user_product_id !== expected || String(item.seller_id) !== String(s.account.mlUserId)) throw new Problem(`Revisá el vínculo de ${item.id} con «${part.value}».`);
        if (item.available_quantity !== part.stock) throw new Problem(`Revisá el stock de «${part.value}» (${item.id}).`);
      }
      if (grouped && !family) family = await mlFamily.commonFamily([{ itemId: item.id, value: part.value, axis }], s, ctx);
      const desc = await api.setDescription(s.token, item.id, d.description, { fetchImpl: ctx.fetchImpl });
      if (!desc.ok) result.warnings.push(`No se cargó la descripción de ${item.id}${named}: cargala a mano en Mercado Libre.`);
      if (!toWeb) continue;
      const variantId = units.get(part.value);
      if (variantId === undefined) { result.warnings.push(`${item.id}${named} quedó publicada; en la web no hay una variante con ese nombre: vinculala desde Productos → Mercado Libre.`); continue; }
      const fresh = await api.getItem(s.token, item.id, { fetchImpl: ctx.fetchImpl });
      const json = fresh.ok && String(fresh.data?.seller_id) === String(s.account.mlUserId) ? fresh.data : { ...item, seller_id: s.account.mlUserId };
      entry.permalink = mlPublish.safePermalink(json.permalink) || entry.permalink;
      const rows = await saveItem(json, ctx);
      const poolId = rows[0]?.poolId;
      if (!json.user_product_id || !poolId) { result.warnings.push(`${item.id}${named} quedó publicada; Mercado Libre todavía no la agrupó: en unos minutos traé las publicaciones y vinculala.`); continue; }
      const link = await mlPools.linkPool(poolId, { productId: result.productId, variantId }, actor);
      if (!link.ok) { result.warnings.push(`${item.id}${named} quedó publicada pero no se pudo vincular (${link.error}).`); continue; }
      entry.linked = true;
      const act = await mlPools.activatePool(poolId, { choice: "web" }, actor, rawCtx);
      if (act.ok) entry.active = true;
      else result.warnings.push(`${item.id}${named} quedó vinculada; para compartir el stock, activala en Productos → Mercado Libre (${act.error}).`);
    }
    if (grouped && !result.message) {
      const verified = await mlFamily.commonFamily(familyEntries(result.items, already, axis), s, ctx);
      result.familyPermalink = verified.permalink;
    }
  } catch (err) {
    console.error("[publicador] publicar:", err);
    uncertain = !!err.uncertain;
    result.message = err instanceof Problem ? err.message : "Algo falló a mitad de camino: revisá la web y Mercado Libre antes de volver a probar.";
  }

  const everything = (!toMl || created === parts.length) && !result.message;
  const anything = created > 0 || result.webCreated || result.familyVariants?.length;
  const state = everything ? "published" : anything ? "partial" : uncertain ? "uncertain" : "draft";
  if (everything) {
    const newMl = toMl && parts.length > 0;
    const where = newMl && toWeb ? "Publicado en Mercado Libre y en la web." : newMl ? "Publicado en Mercado Libre." : "Publicado en la web.";
    result.message = already.length ? `${where} ${parts.length ? "Una parte ya estaba" : "Ya estaba"} en Mercado Libre: no se publicó otra vez ahí.` : where;
  }
  await prisma.pubFicha.update({ where: { id: f.id }, data: { state, result, ...(state === "draft" ? { version: { increment: 1 } } : {}) } });
  return { ok: everything, state, ...result };
}

/**
 * Volver a abrir una ficha que quedó «Hay que revisar» sin nada en Mercado Libre (15/12/2026). Pasó con el adaptador
 * Kingston: /items/validate aceptó y al crear Mercado Libre rechazó una característica opcional; la web ya se había
 * creado, la ficha quedó en partial (bloqueada) y no había forma de corregir el dato y probar de nuevo. Vuelve a draft:
 * se corrige y al publicar se usa el mismo producto de la web (no se crea otro). Solo si en Mercado Libre no quedó nada
 * (ni una publicación ni una variante de familia) y se sabe que no se creó (uncertain no se abre).
 */
async function reopen(id, { version } = {}, actor) {
  const f = await fichas.loadFicha(id);
  if (f.state !== "partial") throw new Problem(f.state === "uncertain" ? "No se sabe si se creó en Mercado Libre: revisalo ahí antes." : "Esta ficha no está para volver a probar.", 409);
  if (Number(version) !== f.version) throw new Problem("La ficha cambió. Recargá la página.", 409);
  const r = f.result && typeof f.result === "object" ? f.result : {};
  if ((r.items || []).length || (r.familyVariants || []).length) throw new Problem("Ya quedó algo publicado en Mercado Libre: revisalo ahí.", 409);
  const claim = await prisma.pubFicha.updateMany({ where: { id: f.id, version: f.version, state: "partial" }, data: { state: "draft", version: { increment: 1 }, updatedBy: actor || null } });
  if (claim.count !== 1) throw new Problem("La ficha cambió. Recargá la página.", 409);
  return { ficha: await fichas.get(id) };
}

module.exports = { preview, publish, publishedFamily, reopen, itemBody, squareUrl, plainToHtml, createWebProduct };
