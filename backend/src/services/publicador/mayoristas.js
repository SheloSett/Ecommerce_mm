// Primera etapa de proveedores en la tienda: lee el catálogo ya obtenido por Trastienda y crea
// borradores. No lee ni escribe en Mercado Libre, no repone stock y no ejecuta el lector del proveedor.
const crypto = require("crypto");
const prisma = require("../../lib/prisma");
const fichas = require("./fichas");
const rules = require("./rules");
const { mlConfig } = require("../ml/mlConfig");
const { internalGet } = require("../ml/mlPublicadorToken");
const { uploadBuffer, deleteByUrl } = require("../../config/cloudinary");

const { Problem } = rules;
const SUPPLIER = "impotekno";
const NAME = "Jorgito (Impotekno)";
const MAX_AGE_MS = 24 * 3600 * 1000;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const inFlight = new Map();

// Mantiene los códigos IMP- del panel anterior. Los códigos que requieren normalización llevan
// además una huella: dos códigos diferentes no pueden terminar en la misma ficha por perder signos.
function skuFor(code) {
  if (/^[A-Z0-9_-]{1,56}$/.test(code)) return "IMP-" + code;
  const visible = code.toUpperCase().replace(/[^A-Z0-9_-]+/g, "-").slice(0, 42) || "PRODUCTO";
  return `IMP-${visible}-${crypto.createHash("sha256").update(code).digest("hex").slice(0, 12).toUpperCase()}`;
}

function photoUrl(value) {
  if (!value) return "";
  try {
    const u = new URL(value);
    if (u.protocol === "https:" && u.hostname === "impotekno.com" && !u.port && !u.username && !u.password
        && u.pathname.startsWith("/fotos/") && !u.search && !u.hash && !/%2f|%5c|%2e/i.test(u.pathname)) return u.href;
  } catch { /* Se informa el problema de la foto al crear, sin visitar otra dirección. */ }
  return "";
}

function parseCatalog(raw, now = new Date()) {
  const invalid = () => { throw new Problem("El catálogo del proveedor llegó incompleto o con un formato inesperado. Probá actualizar más tarde.", 502); };
  if (raw?.version !== 1 || raw.supplier?.id !== SUPPLIER || !Array.isArray(raw.items) || raw.items.length > 10000) invalid();
  const discount = raw.supplier.discount;
  if (!Number.isFinite(discount) || discount < 0 || discount >= 1 || typeof raw.has_error !== "boolean") invalid();
  const at = raw.read_at == null ? null : raw.read_at * 1000;
  if (at !== null && (!Number.isFinite(at) || at <= 0 || at > now.getTime() + 5 * 60000)) invalid();
  const seen = new Set();
  const items = raw.items.map((i) => {
    if (!i || typeof i.code !== "string" || !i.code.trim() || i.code.length > 60 || seen.has(i.code)
        || typeof i.title !== "string" || !i.title.trim() || i.title.length > 160
        || !Number.isFinite(i.price) || i.price <= 0 || i.price > 1e9) invalid();
    seen.add(i.code);
    const cost = Math.round(i.price * (1 - discount) * 100) / 100;
    return { code: i.code, sku: skuFor(i.code), title: i.title, rubro: String(i.rubro || "").slice(0, 60),
      listPrice: i.price, cost, suggestedPrice: Math.ceil(Number((cost * 2 * 1.21).toFixed(6)) / 100) * 100,
      photo: photoUrl(i.photo), bulk: Number.isInteger(i.bulk) && i.bulk > 0 ? i.bulk : null };
  });
  const stale = at === null || now.getTime() - at > MAX_AGE_MS;
  const warning = at === null ? "El proveedor todavía no tiene una lectura guardada."
    : raw.has_error ? "La última revisión falló. Mostramos la última lectura correcta; esperá una lectura nueva antes de crear fichas."
      : stale ? "Esta lectura tiene más de 24 horas. Esperá una lectura nueva antes de crear fichas." : null;
  return { supplier: { id: SUPPLIER, name: NAME, discount }, readAt: at ? new Date(at).toISOString() : null,
    readHours: [8, 16], stale, warning, canImport: !warning, items };
}

async function snapshot(ctx = {}) {
  const cfg = ctx.cfg || mlConfig();
  if (!cfg.publicadorKey || cfg.publicadorKey.length < 32 || !/^[a-z0-9.-]+$/i.test(cfg.publicadorHost || "")) {
    throw new Problem("Todavía falta conectar el catálogo de Trastienda con la tienda.", 503);
  }
  let response;
  try {
    response = await (ctx.getImpl || internalGet)(`${cfg.publicadorUrl.replace(/\/$/, "")}/internal/suppliers/impotekno`, {
      Host: cfg.publicadorHost, "X-Internal-Key": cfg.publicadorKey, Accept: "application/json",
    }, { timeoutMs: 10000, maxBytes: 4 * 1024 * 1024 });
  } catch {
    throw new Problem("No se pudo consultar el catálogo de Trastienda. Probá de nuevo.", 502);
  }
  if (!response.ok) {
    throw new Problem(response.status === 404
      ? "El catálogo todavía no está habilitado para la tienda. Falta actualizar la conexión con Trastienda."
      : "No se pudo consultar el catálogo de Trastienda. Probá de nuevo.", 503);
  }
  return parseCatalog(response.data, ctx.now ? ctx.now() : new Date());
}

async function catalog(ctx = {}) {
  const view = await snapshot(ctx);
  const skus = view.items.map((i) => i.sku);
  const [drafts, products] = await Promise.all([
    prisma.pubFicha.findMany({ where: { sku: { in: skus } }, select: { id: true, sku: true, state: true } }),
    prisma.product.findMany({ where: { sku: { in: skus } }, select: { id: true, sku: true, name: true } }),
  ]);
  const bySku = new Map(drafts.map((f) => [f.sku, f]));
  const webBySku = new Map(products.map((p) => [p.sku, p]));
  return { ...view, items: view.items.map((i) => ({ ...i, ficha: bySku.get(i.sku) || null, product: webBySku.get(i.sku) || null })) };
}

async function downloadPhoto(url, fetchImpl = fetch) {
  if (!photoUrl(url)) throw new Problem("La foto del proveedor no tiene una dirección válida.", 502);
  try {
    const r = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(20000) });
    if (!r.ok || !/^image\/(jpeg|png|webp)(?:;|$)/i.test(r.headers.get("content-type") || "")
        || Number(r.headers.get("content-length")) > MAX_PHOTO_BYTES || !r.body) throw new Error("invalid photo");
    let size = 0;
    const chunks = [];
    for await (const chunk of r.body) {
      size += chunk.length;
      if (size > MAX_PHOTO_BYTES) throw new Error("large photo");
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } catch {
    throw new Problem("No se pudo descargar la foto del proveedor. No se creó la ficha; probá de nuevo.", 502);
  }
}

function draftData(item, view, supplierId) {
  const data = rules.defaultData(item.sku);
  data.title = item.title;
  data.description = `${rules.HEADER}\n\n${item.title}\n\n${rules.CLOSING}`;
  data.price = item.suggestedPrice;
  data.prep_days = 1;
  // El mayorista no informa cantidades ni medidas. No se convierten su disponibilidad o el bulto en stock.
  data.stock = 0;
  data.attributes.BRAND = "";
  data.attributes.MODEL = "";
  data.web = { ...data.web, supplierId, cost: item.cost, active: false };
  data.source = { supplier: SUPPLIER, code: item.code, listPrice: item.listPrice, cost: item.cost, readAt: view.readAt };
  return rules.productData(data, []);
}

async function makeDraft(code, actor, ctx) {
  const sku = skuFor(code);
  const existing = await prisma.pubFicha.findFirst({ where: { sku: { equals: sku, mode: "insensitive" } }, select: { id: true } });
  if (existing) return { created: false, ficha: await fichas.get(existing.id) };
  const view = await snapshot(ctx);
  if (!view.canImport) throw new Problem(view.warning, 409);
  const item = view.items.find((i) => i.code === code);
  if (!item) throw new Problem("Ese producto ya no figura disponible en el catálogo. Actualizá la lista.", 409);
  if (!item.photo) throw new Problem("El proveedor no tiene una foto válida de este producto. Creá la ficha a mano con fotos reales.", 409);

  const buffer = await downloadPhoto(item.photo, ctx.fetchImpl);
  const clean = await fichas.cleanPhoto(buffer);
  let upload;
  try {
    upload = await (ctx.upload || uploadBuffer)(clean, "publicador", { quality: 92, fetch_format: "jpg" });
  } catch {
    throw new Problem("No se pudo guardar la foto. No se creó la ficha; probá de nuevo.", 502);
  }
  const url = upload?.secure_url;
  if (typeof url !== "string" || !/^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\//.test(url)) {
    throw new Problem("No se pudo guardar la foto del proveedor.", 502);
  }
  let id;
  try {
    id = await prisma.$transaction(async (tx) => {
      const supplier = await tx.supplier.upsert({ where: { name: NAME }, create: { name: NAME }, update: {} });
      const f = await tx.pubFicha.create({ data: {
        sku, data: draftData(item, view, supplier.id), createdBy: actor || null, updatedBy: actor || null,
      } });
      await tx.pubFoto.create({ data: { fichaId: f.id, url,
        digest: crypto.createHash("sha256").update(clean).digest("hex"), position: 0 } });
      return f.id;
    });
  } catch (err) {
    try { await (ctx.removeUpload || deleteByUrl)(url); }
    catch { console.error("[mayoristas] No se pudo retirar una foto sin ficha"); }
    // Dos procesos pueden recibir el mismo producto a la vez. La unicidad del SKU decide.
    if (err.code === "P2002") {
      const repeated = await prisma.pubFicha.findFirst({ where: { sku }, select: { id: true } });
      if (repeated) return { created: false, ficha: await fichas.get(repeated.id) };
    }
    throw err;
  }
  return { created: true, ficha: await fichas.get(id) };
}

function createDraft({ code } = {}, actor, ctx = {}) {
  if (typeof code !== "string" || !code.trim() || code.length > 60) throw new Problem("Elegí un producto del catálogo.");
  if (!inFlight.has(code)) inFlight.set(code, makeDraft(code, actor, ctx).finally(() => inFlight.delete(code)));
  return inFlight.get(code);
}

module.exports = { catalog, createDraft, parseCatalog, skuFor, photoUrl, downloadPhoto };
