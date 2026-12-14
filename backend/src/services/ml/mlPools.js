// Acciones del panel sobre los pozos de Mercado Libre: vincular a un producto o variante de la página,
// activar (empezar a compartir stock eligiendo qué número queda), desactivar, resolver un REVISAR y
// reintentar uno frenado. Quién lo hizo sale de la sesión.
const prisma = require("../../lib/prisma");
const stock = require("../stock.service");
const rules = require("./mlRules");
const { getAccessToken, ACCOUNT_ID } = require("./mlAuth");
const { makeCtx, readOne, webStock, withLock, per, mlTarget } = require("./mlSync");
const { linkableUnits, suggestionsFor } = require("./mlListings");
const { DbNull } = require("./mlJson");
const { DEFAULT_DEPOT_BUFFER } = require("../../utils/depotStock");
const { variationWritesStopped } = require("./mlVariationGuard");

const toId = (v) => {
  const n = typeof v === "number" ? v : parseInt(v, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const fail = (error, status = 400) => ({ ok: false, error, status });
const CLEAR_SYNC = {
  agreed: null, agreedSold: DbNull, writeTarget: null, writeBase: DbNull, writeStartedAt: null, writeOutcome: null,
  heldQty: null, heldAt: null, review: DbNull, attempts: 0, nextAttemptAt: null, lastError: null,
};

// Pozo vacío o publicación que pasó a otro grupo en Mercado Libre (revisión del 30/11/2026). Todavía no hay
// un "traspasar el vínculo" que lleve las cuentas al pozo nuevo: se hace a mano con estos pasos.
// Antes: "El producto tiene stock ilimitado en la página: sacale el ilimitado para compartir stock". Desde el
// 10/12/2026 un ∞ puede contar lo del depósito ("se consigue del proveedor", utils/depotStock.js).
const UNLIMITED = "El producto tiene stock ilimitado en la página: cargale lo que hay en el depósito (queda «se consigue del proveedor») o sacale el ilimitado para compartir stock";
const EMPTY_POOL =
  "Mercado Libre pasó esta publicación a otro grupo y ahora está en otro pozo de la lista. Para seguir: " +
  "desactivá y desvinculá este pozo, y vinculá y activá el nuevo. Al activarlo fijate bien qué número " +
  "elegís: las ventas de Mercado Libre del medio no se descuentan solas.";
function readError(r) {
  if (r.kind === "regrouped") {
    return "Mercado Libre pasó esta publicación a otro grupo: tocá \"Traer publicaciones\" para que aparezca " +
      "en su pozo nuevo, y después desactivá y desvinculá este y vinculá el nuevo.";
  }
  return `No se pudo leer Mercado Libre: ${r.message}`;
}

// Ventas de Mercado Libre que la página todavía no copió, para Resolver con "la página". Se cuentan desde lo
// último que la página aplicó: agreedSold, o el punto de partida de una escritura sin cerrar
// (writeBase.sold), y se les resta lo que ya se le bajó a la página al frenar el pozo (review.lowered, que
// anota mlSync). Antes se contaban desde lastRead, que también avanza con lecturas que no se aplicaron (un
// cambio grande en espera, una lectura vieja): esas ventas se perdían (revisión del 30/11/2026).
function missedSalesFor(pool, soldNow) {
  const inFlight = pool.writeTarget !== null && pool.writeTarget !== undefined && pool.writeBase?.sold;
  const base = inFlight ? pool.writeBase.sold : pool.agreedSold;
  const sold = rules.soldDelta(base, soldNow) ?? 0;
  const lowered = Number.isInteger(pool.review?.lowered) ? pool.review.lowered : 0;
  return Math.max(0, sold - lowered);
}

async function getPool(id) {
  const poolId = toId(id);
  if (!poolId) return null;
  return prisma.mlPool.findUnique({ where: { id: poolId } });
}

async function unitInfo(productId, variantId) {
  if (variantId) {
    const v = await prisma.productVariant.findUnique({ where: { id: variantId } });
    if (!v || v.productId !== productId) return null;
    const p = await prisma.product.findUnique({ where: { id: productId } });
    const combo = Array.isArray(v.combination) ? v.combination.map((c) => c?.value).filter(Boolean).join(" / ") : "";
    return { productId, variantId, name: `${p?.name || `Producto #${productId}`}${combo ? ` — ${combo}` : ""}`, qty: v.stock, stockUnlimited: !!v.stockUnlimited, depotBuffer: v.stockUnlimited ? v.depotBuffer ?? null : null };
  }
  const p = await prisma.product.findUnique({ where: { id: productId } });
  if (!p) return null;
  return { productId, variantId: null, name: p.name, qty: p.stock, stockUnlimited: !!p.stockUnlimited, depotBuffer: p.stockUnlimited ? p.depotBuffer ?? null : null };
}

// ─── Listado ────────────────────────────────────────────────────────────────

// El stock de Mercado Libre que se muestra: la lectura MÁS NUEVA entre la del motor (lastRead) y la de
// «Traer publicaciones» (la cantidad de cada publicación, con lastSeenAt). from: "motor" | "traer" | null.
// Antes (hasta el 14/12/2026) mandaba siempre la del motor, pero el motor deja de leer un pozo al desvincularlo:
// su lectura quedaba vieja y tapaba lo que se cambió después en Mercado Libre (el dueño puso 50 en el Rojo, lo
// trajo y seguía viendo 0).
const msOf = (d) => { const t = d ? new Date(d).getTime() : NaN; return Number.isNaN(t) ? 0 : t; };
function mlQtyOf(pool, listings) {
  let best = typeof pool.lastRead?.qty === "number" ? { qty: pool.lastRead.qty, at: msOf(pool.lastReadAt), from: "motor" } : null;
  for (const l of listings) {
    if (!Number.isInteger(l.quantity)) continue;
    const at = msOf(l.lastSeenAt);
    if (!best || at > best.at) best = { qty: l.quantity, at, from: "traer" };
  }
  return best ? { qty: best.qty, from: best.from } : { qty: null, from: null };
}

async function listPools() {
  const [pools, listings, units] = await Promise.all([
    prisma.mlPool.findMany({}),
    prisma.mlListing.findMany({}),
    linkableUnits(),
  ]);
  const byPool = new Map();
  for (const l of listings) {
    if (!l.poolId) continue;
    if (!byPool.has(l.poolId)) byPool.set(l.poolId, []);
    byPool.get(l.poolId).push(l);
  }
  // Clave con "s" para el producto entero de un surtido (no pisa nada: un producto con variantes no tiene otra
  // unidad sin variante).
  const unitByKey = new Map(units.map((u) => [`${u.productId}:${u.variantId ?? ""}`, u]));
  const linkedKeys = new Set(pools.filter((p) => p.productId).map((p) => `${p.productId}:${p.variantId ?? ""}`));
  return pools
    .filter((p) => byPool.has(p.id) || p.productId)
    .map((p) => {
      const ls = byPool.get(p.id) || [];
      const unit = p.productId ? unitByKey.get(`${p.productId}:${p.variantId ?? ""}`) || null : null;
      const ml = mlQtyOf(p, ls);
      return {
        id: p.id, key: p.key, userProductId: p.userProductId,
        productId: p.productId, variantId: p.variantId, active: p.active, status: p.status,
        unitsPerSale: p.unitsPerSale || 1, assorted: !!p.assorted,
        // depotBuffer: "se consigue del proveedor" (qty = lo del depósito; ver utils/depotStock.js)
        unit: unit ? { name: unit.name, sku: unit.sku, productSku: unit.productSku, qty: unit.qty, stockUnlimited: unit.stockUnlimited, depotBuffer: unit.depotBuffer ?? null } : null,
        mlQty: ml.qty, mlQtyFrom: ml.from, lastReadAt: p.lastReadAt, lastSyncAt: p.lastSyncAt, // antes: mlQty: p.lastRead?.qty ?? null
        lastError: p.lastError, review: p.review, pendingWrite: p.writeTarget,
        listings: ls.map((l) => ({
          itemId: l.itemId, variationId: l.variationId || null, title: l.title, sku: l.sku,
          permalink: l.permalink, thumbnail: l.thumbnail, status: l.status, quantity: l.quantity, sold: l.sold,
          price: l.price ?? null, currency: l.currency ?? null, // 30/11/2026: para verlos en el panel
        })),
        suggestions: p.productId ? [] : suggestionsFor(ls, units).map((s) => ({
          productId: s.productId, variantId: s.variantId, name: s.name, sku: s.sku, qty: s.qty, by: s.by, image: s.image, slug: s.slug,
          // 10/12/2026: para que la sugerencia diga "stock ilimitado" (antes decía "stock 0") y lo del depósito
          stockUnlimited: !!s.stockUnlimited, depotBuffer: s.depotBuffer ?? null,
          linked: linkedKeys.has(`${s.productId}:${s.variantId ?? ""}`),
        })),
      };
    })
    // Primero las activas y después las pausadas, cada grupo por título (30/11/2026: con 800 pozos, la lista
    // arrancaba con pausadas viejas). Antes: solo por título.
    .sort((a, b) => statusRank(a) - statusRank(b)
      || (a.listings[0]?.title || a.key).localeCompare(b.listings[0]?.title || b.key, "es"));
}
const statusRank = (p) => (p.listings.some((l) => l.status === "active") ? 0 : p.listings.some((l) => l.status === "paused") ? 1 : 2);

// Buscador de unidades para vincular (productos sin variantes y variantes).
async function searchUnits(q) {
  const text = String(q || "").trim().toLowerCase();
  const units = await linkableUnits();
  const found = (text
    ? units.filter((u) => u.name.toLowerCase().includes(text) || (u.sku && u.sku.toLowerCase().includes(text)))
    : units).slice(0, 30);
  const linked = await prisma.mlPool.findMany({ where: { productId: { not: null } } });
  const linkedKeys = new Set(linked.map((p) => `${p.productId}:${p.variantId ?? ""}`));
  return found.map((u) => ({ ...u, linked: linkedKeys.has(`${u.productId}:${u.variantId ?? ""}`) }));
}

// ─── Vincular ───────────────────────────────────────────────────────────────

function linkPool(id, body, actor) {
  return withLock(() => linkPoolLocked(id, body || {}, actor));
}
// unitsPerSale: cuántas unidades del producto de la web son una venta de esta publicación (un pack de 5 = 5).
// assorted: se entrega surtido: va con el producto entero aunque tenga variantes (09/12/2026).
async function linkPoolLocked(id, { productId, variantId, unitsPerSale, assorted }, actor) {
  const pool = await getPool(id);
  if (!pool) return fail("No existe ese pozo", 404);
  if (pool.active) return fail("Primero desactivá el vínculo actual");
  const pid = toId(productId);
  const vid = variantId == null || variantId === "" ? null : toId(variantId);
  if (!pid || (variantId != null && variantId !== "" && !vid)) return fail("Elegí un producto de la página");

  const units = unitsPerSale == null || unitsPerSale === "" ? 1 : Number(unitsPerSale);
  if (!Number.isInteger(units) || units < 1 || units > 1000) return fail("Las unidades por venta tienen que ser un número entero entre 1 y 1000");
  const isAssorted = assorted === true;
  if (isAssorted && vid) return fail("Surtido es para el producto entero, sin elegir una variante");
  if (!vid) {
    const variants = await prisma.productVariant.count({ where: { productId: pid } });
    if (variants > 0 && !isAssorted) return fail("Ese producto tiene variantes: vinculá la variante que corresponde, o marcá que se entrega surtido");
    if (variants === 0 && isAssorted) return fail("Ese producto no tiene variantes: no hace falta marcarlo como surtido");
  }
  const unit = await unitInfo(pid, vid);
  if (!unit) return fail("No existe ese producto o variante");

  await prisma.mlPool.update({
    where: { id: pool.id },
    data: { ...CLEAR_SYNC, productId: pid, variantId: vid, unitsPerSale: units, assorted: isAssorted, active: false, status: "OK", linkedAt: new Date(), linkedBy: actor ? String(actor).slice(0, 120) : null, dirty: true },
  });
  return { ok: true, unit, unitsPerSale: units, assorted: isAssorted };
}

function unlinkPool(id) {
  return withLock(() => unlinkPoolLocked(id));
}
async function unlinkPoolLocked(id) {
  const pool = await getPool(id);
  if (!pool) return fail("No existe ese pozo", 404);
  // Un vínculo que comparte stock se desactiva primero (deactivatePool espera a que se cierre una
  // escritura en camino). Antes se podía desvincular directo por la API (dos pestañas, dos admins) y se
  // perdía la cuenta de una venta que esa escritura pudo pisar (revisión del 30/11/2026).
  if (pool.active) return fail("Primero desactivá el vínculo (deja de compartir stock) y después desvinculalo", 409);
  await prisma.mlPool.update({
    where: { id: pool.id },
    data: { ...CLEAR_SYNC, productId: null, variantId: null, unitsPerSale: 1, assorted: false, active: false, status: "OK", linkedAt: null, linkedBy: null, dirty: false },
  });
  return { ok: true };
}

// ─── Activar / resolver ─────────────────────────────────────────────────────

/**
 * Empieza (o vuelve) a compartir stock. choice: "web" (queda el número de la página), "ml" (queda el de
 * Mercado Libre) o "number" (queda number). Lee Mercado Libre en el momento, deja la página en el
 * número elegido y el motor se encarga de escribirlo en Mercado Libre si hace falta.
 */
function activatePool(id, body, actor, rawCtx = {}) {
  return withLock(() => activatePoolLocked(id, body || {}, actor, rawCtx, false));
}
// resolving: es "Resolver" un pozo que ya compartía stock y quedó frenado (REVISAR o ERROR). Ahí, si
// queda el número de la página, primero se le descuentan las ventas que hizo Mercado Libre desde la
// última lectura (mientras estuvo frenado la página no las copió). En la primera activación no: hasta
// ese momento el stock se manejaba a mano en los dos lados y el número de la página ya es el que vale.
// onlyIfMatch ("Activar las que coinciden", mlBulkActivate.js): se activa solo si Mercado Libre muestra, en
// esta lectura, lo mismo que la página (en los packs: la página dividida por las unidades del pack).
// countDepot (10/12/2026): un ∞ de los de siempre pasa a "se consigue del proveedor" desde esta misma ventana,
// con el número escrito como lo del depósito y el colchón de siempre (el dueño: "no me hagas tener que irme a
// la publicación"). Solo con choice "number".
async function activatePoolLocked(id, { choice, number, onlyIfMatch = false, countDepot = false } = {}, actor, rawCtx = {}, resolving = false) {
  const ctx = makeCtx(rawCtx);
  const pool = await getPool(id);
  if (!pool) return fail("No existe ese pozo", 404);
  if (!pool.productId) return fail("Primero vinculá el pozo a un producto de la página");
  // Activar uno que ya comparte stock borraba las cuentas de una escritura en camino y no descontaba las
  // ventas de Mercado Libre sin leer. Un pozo activo frenado se arregla con Resolver (resolving).
  // Revisión del 30/11/2026: el panel escondía el botón, pero la API lo aceptaba.
  if (pool.active && !resolving) return fail("Este vínculo ya comparte stock", 409);
  // Un surtido se activa de otra forma: no elige número. De ahí en más Mercado Libre recibe la suma de las
  // variantes de la página (menos lo vendido sin descontar): ver mlAssorted.js. Lo vendido en Mercado Libre se
  // sigue descontando a mano en cada venta. Un pack de un solo artículo va por el motor (mlSync, "Packs").
  if (pool.assorted) return activateAssorted(pool, actor, rawCtx);
  const k = per(pool);
  const members = await prisma.mlListing.findMany({ where: { poolId: pool.id } });
  // Mercado Libre pasó la publicación a otro grupo y "Traer publicaciones" la movió a un pozo nuevo:
  // este quedó vacío. Antes la ventana fallaba con "El pozo no tiene publicaciones" sin decir qué hacer.
  if (!members.length) return fail(EMPTY_POOL);
  // Variaciones del modelo viejo (los colores adentro de la publicación): desde el 11/12/2026 se pueden
  // activar, salvo que estén frenadas porque una escritura perdió un color (mlVariationGuard).
  // Antes: fail("Esta publicación tiene variaciones del modelo viejo de Mercado Libre: todavía no se puede compartir su stock. ...")
  if (members.some((m) => m.variationId)) {
    const stopped = await variationWritesStopped();
    if (stopped) return fail(`Las publicaciones con colores adentro están frenadas: ${stopped.reason}`, 409);
  }
  if (!["web", "ml", "number"].includes(choice)) return fail("Elegí qué número queda");
  const typed = choice === "number" ? parseInt(number, 10) : null;
  if (choice === "number" && (!Number.isInteger(typed) || typed < 0 || typed > 99999 || String(number).trim() !== String(typed))) {
    return fail("El número tiene que ser un entero entre 0 y 99999");
  }

  const account = await prisma.mlAccount.findUnique({ where: { id: ACCOUNT_ID } });
  if (!account || account.status !== "CONECTADA") return fail("Mercado Libre no está conectado");
  // Activar o resolver cambia el stock de la página: en Apagado no (revisión del 30/11/2026).
  if (account.mode === "APAGADO") return fail("Mercado Libre está en Apagado: pasalo a Observar o Activo para activar vínculos");
  const unit = { productId: pool.productId, variantId: pool.variantId ?? null };
  const before = await webStock(unit);
  if (before.missing) return fail(before.reason || "El producto vinculado ya no existe");
  const convert = countDepot === true && before.unlimited;
  if (convert && choice !== "number") return fail("Escribí cuánto hay en el depósito");
  if (before.unlimited && !convert) return fail(UNLIMITED);
  // "Se consigue del proveedor" (10/12/2026): el número que vale es lo del depósito, que se carga en la web.
  // "Lo de Mercado Libre" incluye el colchón: pasarlo al depósito inventaría unidades.
  if (before.counted && choice === "ml") return fail(`Este producto se consigue del proveedor: queda lo del depósito de la web (${before.qty}) y Mercado Libre va a mostrar eso más el colchón de ${before.buffer}. Elegí «la web» u otro número para el depósito.`);

  const t = await getAccessToken({ now: ctx.now, cfg: ctx.cfg, fetchImpl: ctx.fetchImpl });
  if (!t.ok) return fail(t.message);
  const r = await readOne(pool, account, { token: t.token }, ctx);
  if (!r.ok) return fail(readError(r));
  const snap = { qty: r.qty, sold: r.sold };
  if (onlyIfMatch && snap.qty !== mlTarget(before.qty, pool, before.buffer)) {
    return fail(`Ya no coinciden: Mercado Libre tiene ${snap.qty} y la web ${before.qty}${k > 1 ? ` (${mlTarget(before.qty, pool, before.buffer)} packs de ${k})` : ""}. Activala con su botón, eligiendo el número.`, 409);
  }
  // Siempre en unidades de la página: lo de Mercado Libre, por las unidades del pack.
  const N = choice === "web" ? before.qty : choice === "ml" ? snap.qty * k : typed;
  const now = ctx.now();
  // Antes: soldDelta(pool.lastRead?.sold, snap.sold). Ver missedSalesFor.
  const missedSales = (resolving ? missedSalesFor(pool, snap.sold) : 0) * k; // en unidades de la página

  const result = await stock.transaction(async (tx) => {
    await stock.lockUnits(tx, [unit]);
    if (convert) {
      // Pasa a contar lo del depósito (si mientras tanto alguien ya lo hizo, se deja su colchón)
      const fresh = await webStock(unit, tx);
      if (fresh.unlimited) {
        const data = { depotBuffer: DEFAULT_DEPOT_BUFFER };
        if (unit.variantId) await tx.productVariant.update({ where: { id: unit.variantId }, data });
        else await tx.product.update({ where: { id: unit.productId }, data });
      }
    }
    const web = await webStock(unit, tx);
    if (web.missing || web.unlimited) return { error: "El producto cambió mientras tanto: probá de nuevo" };
    // Si se eligió "la página", vale el número de AHORA (pudo entrar una venta en el medio), menos las
    // ventas de Mercado Libre que la página no copió mientras el pozo estuvo frenado.
    let webNow = web.qty;
    if (choice === "web" && missedSales > 0) {
      const sold = await stock.adjustStock({
        productId: unit.productId, variantId: unit.variantId ?? undefined, delta: -missedSales,
        reason: stock.REASONS.VENTA_ML, ref: { type: "ml", id: pool.key }, actor: "Mercado Libre",
        note: `${missedSales === 1 ? "Venta" : `${missedSales} ventas`} en Mercado Libre mientras el vínculo estaba frenado`, tx,
      });
      if (sold.ok) webNow = sold.after;
    }
    const target = choice === "web" ? webNow : N;
    const adj = await stock.adjustStock({
      productId: unit.productId, variantId: unit.variantId ?? undefined, setTo: target,
      reason: stock.REASONS.VINCULO_ML, ref: { type: "ml", id: pool.key }, actor,
      note: `Vínculo con Mercado Libre activado (Mercado Libre tenía ${snap.qty})`, tx,
    });
    await tx.mlPool.update({
      where: { id: pool.id },
      data: {
        ...CLEAR_SYNC, active: true, status: "OK",
        agreed: snap.qty, agreedSold: snap.sold, ...rules.afterRead(pool, snap, now), dirty: true,
      },
    });
    await tx.mlCycle.create({
      data: { poolId: pool.id, kind: "VINCULO", readQty: snap.qty, webBefore: web.qty, webAfter: adj.ok ? adj.after : web.qty, result: choice, detail: `Activado por ${actor || "el panel"}: queda ${target}${convert ? " en el depósito (pasó a «se consigue del proveedor»)" : ""}` },
    });
    return { number: target, buffer: web.counted ? web.buffer : null };
  });
  if (result.error) return fail(result.error, 409);

  // El motor escribe el número en Mercado Libre en la próxima pasada (si hace falta).
  require("./mlWorker").kick(rawCtx);
  // buffer: "se consigue del proveedor" — number es lo del depósito y Mercado Libre va a mostrar eso + buffer
  return { ok: true, number: result.number, ml: snap.qty, ...(result.buffer != null ? { buffer: result.buffer, mlWill: mlTarget(result.number, pool, result.buffer) } : {}) };
}

async function activateAssorted(pool, actor, rawCtx) {
  const members = await prisma.mlListing.findMany({ where: { poolId: pool.id } });
  if (!members.length) return fail(EMPTY_POOL);
  if (members.some((m) => m.variationId)) return fail("Esta publicación tiene variaciones del modelo viejo de Mercado Libre: todavía no se le puede escribir el stock.");
  const account = await prisma.mlAccount.findUnique({ where: { id: ACCOUNT_ID } });
  if (!account || account.status !== "CONECTADA") return fail("Mercado Libre no está conectado");
  if (account.mode === "APAGADO") return fail("Mercado Libre está en Apagado: pasalo a Observar o Activo para activar vínculos");
  const mlAssorted = require("./mlAssorted");
  const plan = await mlAssorted.targetFor(pool);
  if (plan.skip) return fail(plan.skip);
  await prisma.mlPool.update({ where: { id: pool.id }, data: { ...CLEAR_SYNC, active: true, status: "OK", dirty: false } });
  await prisma.mlCycle.create({ data: { poolId: pool.id, kind: "VINCULO", webBefore: plan.sum, webAfter: plan.sum, result: "surtido", detail: `Activado por ${actor || "el panel"}: Mercado Libre va a mostrar ${plan.target} (la suma de las variantes de la página${plan.pending ? `, menos ${plan.pending} vendidas sin descontar` : ""})` } });
  mlAssorted.kick();
  mlAssorted.tick(rawCtx).catch((err) => console.error("[mercadolibre] surtido:", err.message));
  return { ok: true, number: plan.target, assorted: true };
}

function resolvePool(id, body, actor, ctx) {
  return withLock(async () => {
    const pool = await getPool(id);
    if (!pool) return fail("No existe ese pozo", 404);
    if (pool.status !== "REVISAR" && pool.status !== "ERROR") return fail("Ese pozo no está para revisar");
    return activatePoolLocked(id, body || {}, actor, ctx, pool.active);
  });
}

/**
 * Para la ventana de Activar / Resolver: los números de este momento (lee Mercado Libre). Las ventas de
 * Mercado Libre desde la última lectura solo cuentan para Resolver (ver activatePoolLocked).
 */
async function peekPool(id, rawCtx = {}) {
  const ctx = makeCtx(rawCtx);
  const pool = await getPool(id);
  if (!pool) return fail("No existe ese pozo", 404);
  if (!pool.productId) return fail("El pozo no está vinculado");
  const account = await prisma.mlAccount.findUnique({ where: { id: ACCOUNT_ID } });
  if (!account || account.status !== "CONECTADA") return fail("Mercado Libre no está conectado");
  const web = await webStock({ productId: pool.productId, variantId: pool.variantId ?? null });
  if (web.missing) return fail(web.reason || "El producto vinculado ya no existe");
  const members = await prisma.mlListing.count({ where: { poolId: pool.id } });
  if (!members) return fail(EMPTY_POOL);
  const t = await getAccessToken({ now: ctx.now, cfg: ctx.cfg, fetchImpl: ctx.fetchImpl });
  if (!t.ok) return fail(t.message);
  const r = await readOne(pool, account, { token: t.token }, ctx);
  if (!r.ok) return fail(readError(r));
  const resolving = pool.active && (pool.status === "REVISAR" || pool.status === "ERROR");
  // Antes: soldDelta(pool.lastRead?.sold, r.sold). Ver missedSalesFor.
  const k = per(pool);
  const missedSales = (resolving ? missedSalesFor(pool, r.sold) : 0) * k; // en unidades de la página
  return {
    // ml: lo que muestra Mercado Libre (packs). mlUnits: eso en unidades de la página. unitsPerSale: del pack.
    // buffer: "se consigue del proveedor" (web = lo del depósito; Mercado Libre va a mostrar eso + buffer).
    ok: true, ml: r.qty, mlUnits: r.qty * k, unitsPerSale: k, web: web.unlimited ? null : web.qty, unlimited: !!web.unlimited, missedSales,
    buffer: web.counted ? web.buffer : null,
    webAfterSales: web.unlimited ? null : Math.max(0, web.qty - missedSales),
  };
}

function deactivatePool(id) {
  return withLock(() => deactivatePoolLocked(id));
}
async function deactivatePoolLocked(id) {
  const pool = await getPool(id);
  if (!pool) return fail("No existe ese pozo", 404);
  // Con una escritura sin cerrar, desactivar perdería la cuenta de una venta que esa escritura pudo
  // pisar: se espera a que el motor la cierre (tarda menos de un minuto).
  if (pool.active && pool.status === "OK" && pool.writeTarget !== null) {
    return fail("Hay un cambio en camino a Mercado Libre: probá de nuevo en un minuto", 409);
  }
  await prisma.mlPool.update({ where: { id: pool.id }, data: { ...CLEAR_SYNC, active: false, status: pool.productId ? "OK" : pool.status, dirty: true } });
  return { ok: true };
}

// Reintentar un pozo frenado por un error (ERROR, CERRADO, ROTO). REVISAR se resuelve eligiendo número
// (resolvePool, que también sirve para un ERROR).
function checkPool(id) {
  return withLock(() => checkPoolLocked(id));
}
async function checkPoolLocked(id) {
  const pool = await getPool(id);
  if (!pool) return fail("No existe ese pozo", 404);
  if (pool.status === "REVISAR") return fail("Este pozo necesita que elijas el número correcto");
  if (!pool.productId) return fail("El pozo no está vinculado");
  await prisma.mlPool.update({ where: { id: pool.id }, data: { status: "OK", attempts: 0, nextAttemptAt: null, lastError: null, dirty: true } });
  require("./mlWorker").kick();
  return { ok: true };
}

async function poolCycles(id, take = 50) {
  const pool = await getPool(id);
  if (!pool) return fail("No existe ese pozo", 404);
  const cycles = await prisma.mlCycle.findMany({ where: { poolId: pool.id }, orderBy: { id: "desc" }, take: Math.min(200, Math.max(1, take)) });
  return { ok: true, cycles };
}

module.exports = { listPools, searchUnits, linkPool, unlinkPool, activatePool, resolvePool, deactivatePool, checkPool, poolCycles, peekPool, unitInfo, missedSalesFor };
