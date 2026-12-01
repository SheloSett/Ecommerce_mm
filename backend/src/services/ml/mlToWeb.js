// "En Mercado Libre y no en la página" (01/12/2026). Pedido del dueño: que los dos canales queden parejos,
// siempre avisándole: lo que está en la web y no en Mercado Libre se publica allá (MlPublishLauncher), y lo
// que está en Mercado Libre y no en la web se crea en la web. Esto es lo segundo.
//
// webDraft(poolId): lee la publicación de Mercado Libre (título, descripción, fotos, precio, stock, SKU) y
// arma el borrador del producto para la web. No guarda nada: el panel lo muestra, el admin completa el
// costo y los precios de la web y confirma. El producto se crea con el alta de siempre
// (POST /api/products, con las fotos bajadas por mlImage) y después se vincula con el pozo.
//
// mlImage(url): baja una foto de Mercado Libre para el panel (el navegador no puede: mlstatic.com no manda
// CORS). Solo https y solo mlstatic.com, sin redirecciones, con tope de tamaño y de tiempo.
const prisma = require("../../lib/prisma");
const api = require("./mlApi");
const { getAccessToken, ACCOUNT_ID } = require("./mlAuth");
const { makeCtx } = require("./mlSync");
const { skuOf } = require("./mlListings");

const ML_IMG = /(^|\.)mlstatic\.com$/i;
const MAX_PHOTOS = 9;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const fail = (error, status = 400) => ({ ok: false, error, status });
const toId = (v) => {
  const n = typeof v === "number" ? v : parseInt(v, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// Una dirección de foto de Mercado Libre en https, o null si no es de mlstatic.com.
function mlPhotoUrl(value) {
  if (typeof value !== "string" || value.length > 600) return null;
  try {
    const u = new URL(value.replace(/^http:\/\//i, "https://"));
    return u.protocol === "https:" && ML_IMG.test(u.hostname) && !u.username && !u.password && !u.port ? u.toString() : null;
  } catch {
    return null;
  }
}

// La descripción de Mercado Libre sin el membrete ni el cierre de la casa: en la web no van.
function webDescription(text) {
  let t = String(text || "").replace(/\r/g, "").replace(/\u0000/g, "");
  t = t.replace(/^\s*IGWT\s*Store\s+te\s+trae\s+lo\s+mejor\s*(\/|\n)?\s*¡?\s*IMPORTADORES\s+DIRECTOS\s*!?\s*\n?/i, "");
  const cut = t.search(/Producto nuevo\.\s*Hacemos facturas|¿?\s*POR\s+QU[EÉ]\s+COMPRARNOS\s*\??/i);
  if (cut >= 0) t = t.slice(0, cut);
  return t.trim().slice(0, 8000);
}

async function webDraft(poolId, rawCtx = {}) {
  const ctx = makeCtx(rawCtx);
  const id = toId(poolId);
  if (!id) return fail("Publicación inválida");
  const pool = await prisma.mlPool.findUnique({ where: { id } });
  if (!pool) return fail("No existe esa publicación", 404);
  if (pool.productId) return fail("Esta publicación ya está vinculada con un producto de la página");
  const listings = await prisma.mlListing.findMany({ where: { poolId: id } });
  if (!listings.length) return fail("Esta publicación ya no está en la lista: tocá \"Traer publicaciones\"");
  const main = listings.find((l) => l.status === "active") || listings[0];

  const account = await prisma.mlAccount.findUnique({ where: { id: ACCOUNT_ID } });
  if (!account || account.status !== "CONECTADA") return fail("Mercado Libre no está conectado");
  const t = await getAccessToken({ now: ctx.now, cfg: ctx.cfg, fetchImpl: ctx.fetchImpl });
  if (!t.ok) return fail(t.message);
  const r = await api.getItem(t.token, main.itemId, { fetchImpl: ctx.fetchImpl });
  if (!r.ok) return fail(`No se pudo leer la publicación en Mercado Libre: ${r.message}`, 502);
  const item = r.data || {};
  if (String(item.seller_id) !== String(account.mlUserId)) return fail("Esa publicación no es de la cuenta de la tienda", 403);
  const d = await api.getDescription(t.token, main.itemId, { fetchImpl: ctx.fetchImpl });

  const photos = [];
  for (const p of Array.isArray(item.pictures) ? item.pictures : []) {
    const url = mlPhotoUrl(p?.secure_url) || mlPhotoUrl(p?.url);
    if (url && !photos.includes(url)) photos.push(url);
    if (photos.length >= MAX_PHOTOS) break;
  }
  const warnings = [];
  const hasVariations = Array.isArray(item.variations) && item.variations.length > 0;
  if (hasVariations) {
    warnings.push("Esta publicación tiene colores adentro (formato viejo de Mercado Libre): se crea el producto con los datos generales. Los colores se cargan después como variantes y cada uno se vincula con el suyo.");
  }
  if (item.condition === "used") warnings.push("En Mercado Libre está publicado como usado.");
  if (!d.ok) warnings.push("No se pudo leer la descripción: escribila a mano.");
  if (!photos.length) warnings.push("La publicación no tiene fotos que se puedan traer.");

  const qty = Number.isInteger(item.available_quantity) ? item.available_quantity : main.quantity;
  return {
    ok: true,
    draft: {
      poolId: id,
      itemId: main.itemId,
      permalink: main.permalink || null,
      name: String(item.title || main.title || "").trim().toUpperCase().slice(0, 200),
      description: d.ok ? webDescription(d.data?.plain_text) : "",
      price: typeof item.price === "number" && Number.isFinite(item.price) ? item.price : null,
      currency: item.currency_id === "USD" ? "USD" : "ARS",
      qty: Number.isInteger(qty) && qty >= 0 ? qty : 0,
      sku: skuOf(item) || main.sku || "",
      photos,
      hasVariations,
      warnings,
    },
  };
}

/**
 * Baja una foto de Mercado Libre (para el panel). Devuelve { ok, contentType, buffer } o { ok:false }.
 * Solo https://*.mlstatic.com, sin seguir redirecciones, imágenes de hasta MAX_IMAGE_BYTES.
 */
async function mlImage(rawUrl, { fetchImpl = globalThis.fetch } = {}) {
  const url = mlPhotoUrl(rawUrl);
  if (!url) return fail("Solo fotos de Mercado Libre");
  let res;
  try {
    res = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(15000) });
  } catch {
    return fail("No se pudo bajar la foto de Mercado Libre", 502);
  }
  if (!res.ok) return fail("Mercado Libre no devolvió la foto", 502);
  const contentType = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!/^image\/(jpeg|png|webp|gif)$/.test(contentType)) return fail("Eso no es una foto", 502);
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > MAX_IMAGE_BYTES) return fail("La foto es demasiado grande", 413);
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > MAX_IMAGE_BYTES) return fail("La foto es demasiado grande", 413);
  return { ok: true, contentType, buffer };
}

module.exports = { webDraft, mlImage, webDescription, mlPhotoUrl, MAX_PHOTOS };
