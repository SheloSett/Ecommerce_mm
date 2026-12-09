// Stock de Mercado Libre para las publicaciones SURTIDAS (09/12/2026).
//
// Un surtido va vinculado con el producto entero (en Mercado Libre es una sola publicación; en la página tiene
// colores). No entra en el motor de stock compartido (mlSync), porque de una venta de Mercado Libre no se
// puede saber qué color salió: eso lo dice el admin en el detalle de la venta (mlSales.deductAssorted). Pero
// sin nada más, Mercado Libre se quedaba con un número viejo (1971 contra 344 en la página) y seguía vendiendo.
//
// Acá va UN SOLO SENTIDO, de la página a Mercado Libre. A cada surtido activado se le escribe:
//
//     ( suma del stock de las variantes activas − unidades vendidas en ML todavía sin descontar ) / unidades del pack
//
// "Sin descontar" = ventas pagadas de esa publicación, posteriores al vínculo, a las que el admin todavía no
// les cargó qué mandó. Se restan para que el número no vuelva a subir entre que Mercado Libre vende y el admin
// descuenta. No hace falta llevar la cuenta de los vendidos como en mlSync: el número de Mercado Libre nunca
// se copia a la página, así que una escritura que pisa una venta se corrige sola en la vuelta siguiente,
// cuando esa venta aparece en ml_sales.
//
// Solo en modo Activo. Corre cada 2 minutos y apenas se descuenta o se deshace un surtido.
const prisma = require("../../lib/prisma");
const adapter = require("./mlAdapter");
const { getAccessToken, ACCOUNT_ID } = require("./mlAuth");
const { makeCtx, readOne, brake, withLock, per } = require("./mlSync");

const EVERY_MS = 2 * 60 * 1000;
const clip = (text, max = 300) => (text == null ? null : String(text).slice(0, max));

/** Unidades de la página vendidas en Mercado Libre por este surtido y todavía sin descontar. */
async function pendingUnits(pool, itemIds) {
  if (!itemIds.length) return 0;
  const sales = await prisma.mlSale.findMany({ where: { status: "paid", ...(pool.linkedAt ? { dateCreated: { gte: pool.linkedAt } } : {}) } });
  let units = 0;
  for (const s of sales) {
    for (const it of Array.isArray(s.items) ? s.items : []) {
      if (itemIds.includes(it.itemId) && !Array.isArray(it.picked)) units += (it.quantity || 0) * per(pool);
    }
  }
  return units;
}

/** Lo que tiene que mostrar Mercado Libre: { target, sum, pending } o { skip: motivo }. */
async function targetFor(pool) {
  const variants = await prisma.productVariant.findMany({ where: { productId: pool.productId } });
  const active = variants.filter((v) => v.active !== false);
  if (!active.length) return { skip: "El producto de la página ya no tiene variantes activas" };
  if (active.some((v) => v.stockUnlimited)) return { skip: "Alguna variante tiene stock ilimitado en la página: no hay un número para Mercado Libre" };
  const listings = await prisma.mlListing.findMany({ where: { poolId: pool.id } });
  const sum = active.reduce((a, v) => a + (v.stock || 0), 0);
  const pending = await pendingUnits(pool, [...new Set(listings.map((l) => l.itemId))]);
  return { target: Math.max(0, Math.floor((sum - pending) / per(pool))), sum, pending };
}

let lastRun = 0;
let wanted = false;
function kick() { wanted = true; }

/** Una pasada por los surtidos activados. Devuelve { written, checked } o { skipped }. */
function sync(rawCtx = {}) {
  return withLock(() => syncLocked(makeCtx(rawCtx)));
}
async function syncLocked(ctx) {
  wanted = false;
  lastRun = ctx.now().getTime();
  if (!ctx.cfg.enabled) return { skipped: "deshabilitado" };
  const account = await prisma.mlAccount.findUnique({ where: { id: ACCOUNT_ID } });
  if (!account || account.status !== "CONECTADA" || account.mode !== "ACTIVO") return { skipped: "no_activo" };
  if (account.pausedUntil && account.pausedUntil > ctx.now()) return { skipped: "frenada" };
  const pools = await prisma.mlPool.findMany({ where: { assorted: true, active: true, status: "OK", productId: { not: null } } });
  if (!pools.length) return { checked: 0, written: 0 };
  const t = await getAccessToken({ now: ctx.now, cfg: ctx.cfg, fetchImpl: ctx.fetchImpl });
  if (!t.ok) return { skipped: "token" };
  const tokenBox = { token: t.token };
  const out = { checked: 0, written: 0 };
  for (const pool of pools) {
    const now = ctx.now();
    const plan = await targetFor(pool);
    if (plan.skip) { await prisma.mlPool.update({ where: { id: pool.id }, data: { lastError: clip(plan.skip), lastSyncAt: now } }); continue; }
    const r = await readOne(pool, account, tokenBox, ctx, true);
    if (!r.ok) {
      await prisma.mlPool.update({ where: { id: pool.id }, data: { lastError: clip(`No se pudo leer Mercado Libre: ${r.message}`) } });
      if (r.kind === "rate_limit") { await brake(ctx, r.retryAfterMs); return { ...out, stopped: "rate_limit" }; }
      continue;
    }
    out.checked++;
    const read = { lastRead: { qty: r.qty, sold: r.sold || {} }, lastReadAt: now, lastSyncAt: now };
    if (r.target.variationId) {
      await prisma.mlPool.update({ where: { id: pool.id }, data: { ...read, lastError: "Publicación con variaciones del modelo viejo: no se le escribe el stock" } });
      continue;
    }
    if (r.qty === plan.target) { await prisma.mlPool.update({ where: { id: pool.id }, data: { ...read, lastError: null } }); continue; }
    const w = await adapter.writePool({ token: tokenBox.token, target: r.target, quantity: plan.target, fetchImpl: ctx.fetchImpl });
    const detail = `Surtido: ${plan.sum} en la página${plan.pending ? ` − ${plan.pending} vendidas sin descontar` : ""}${per(pool) > 1 ? `, de a ${per(pool)}` : ""} → ${plan.target}. Mercado Libre: ${r.qty} → ${plan.target}`;
    if (w.ok) {
      await prisma.mlPool.update({ where: { id: pool.id }, data: { ...read, lastRead: { qty: plan.target, sold: r.sold || {} }, lastError: null } });
      await prisma.mlCycle.create({ data: { poolId: pool.id, kind: "ESCRIBE", readQty: r.qty, writeQty: plan.target, storedQty: w.stored ?? null, webBefore: plan.sum, webAfter: plan.sum, result: "ok", detail: clip(detail, 500) } });
      out.written++;
    } else {
      await prisma.mlPool.update({ where: { id: pool.id }, data: { ...read, lastError: clip(`Mercado Libre no aceptó el stock ${plan.target}: ${w.message}`) } });
      await prisma.mlCycle.create({ data: { poolId: pool.id, kind: "ESCRIBE", readQty: r.qty, writeQty: plan.target, result: "rechazado", detail: clip(w.message, 500) } });
      if (w.kind === "rate_limit") { await brake(ctx, w.retryAfterMs); return { ...out, stopped: "rate_limit" }; }
    }
    await ctx.sleep?.(150);
  }
  return out;
}

/** Cada minuto desde el cron: corre cada 2 minutos, o enseguida si se descontó o deshizo un surtido. */
async function tick(rawCtx = {}) {
  const ctx = makeCtx(rawCtx);
  if (!ctx.cfg.enabled) return null;
  if (!wanted && ctx.now().getTime() - lastRun < EVERY_MS) return null;
  return sync(rawCtx);
}

module.exports = { targetFor, pendingUnits, sync, tick, kick };
