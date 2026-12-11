// "Activar las que coinciden" (09/12/2026): los vínculos sin activar donde la web y Mercado Libre ya muestran
// lo mismo se activan de una vez, quedando ese número. En los packs, "lo mismo" es Mercado Libre = web dividido
// las unidades del pack (mlTarget). Los que no coinciden se listan con los dos números para activarlos uno por
// uno eligiendo cuál queda; los surtidos (se activan con su propio botón), los frenados, los de variaciones del
// formato viejo y los de stock ilimitado quedan afuera, con el motivo.
//
// Con un número escrito (apply, items[].number) se activa con ese número aunque coincidan o no: en las de
// números distintos es la forma de activarlas desde acá.
//
// La lista usa la última lectura del motor (el barrido también lee los vinculados sin activar). Al activar, cada
// uno vuelve a leer Mercado Libre y se activa solo si sigue coincidiendo (mlPools.activatePool, onlyIfMatch):
// una venta en el medio no lo activa con un número viejo.
const prisma = require("../../lib/prisma");
const { webStock, mlTarget, per, makeCtx } = require("./mlSync");
const mlPools = require("./mlPools");

const MAX_PER_CALL = 15; // el panel manda de a tandas y muestra el avance (cada una lee Mercado Libre)

async function plan() {
  const pools = await prisma.mlPool.findMany({ where: { productId: { not: null }, active: false } });
  const listings = pools.length ? await prisma.mlListing.findMany({ where: { poolId: { in: pools.map((p) => p.id) } } }) : [];
  const byPool = new Map();
  for (const l of listings) {
    if (!byPool.has(l.poolId)) byPool.set(l.poolId, []);
    byPool.get(l.poolId).push(l);
  }
  const match = [];
  const differ = [];
  const skipped = [];
  for (const p of pools) {
    const ls = byPool.get(p.id) || [];
    const head = ls.find((l) => l.status === "active") || ls[0] || null;
    const info = await mlPools.unitInfo(p.productId, p.variantId ?? null);
    const base = {
      poolId: p.id, title: head?.title || p.key, itemId: head?.itemId || null, permalink: head?.permalink || null,
      thumbnail: head?.thumbnail || null, paused: ls.length > 0 && !ls.some((l) => l.status === "active"),
      unitName: info?.name || `Producto #${p.productId}`, unitsPerSale: per(p),
    };
    const skip = (reason) => skipped.push({ ...base, reason });
    if (p.assorted) { skip("Surtido: se activa con su propio botón"); continue; }
    if (p.status !== "OK") { skip("Tiene un problema: resolvelo primero desde la lista"); continue; }
    if (!ls.length) { skip("Mercado Libre la pasó a otro grupo: hay que volver a vincularla"); continue; }
    // Las de colores adentro (modelo viejo) se activan de a una mientras se prueban (11/12/2026)
    if (ls.some((l) => l.variationId)) { skip("Tiene los colores adentro (modelo viejo de Mercado Libre): se activa con su botón"); continue; }
    const web = await webStock({ productId: p.productId, variantId: p.variantId ?? null });
    if (web.missing) { skip(web.reason || "El producto de la web ya no existe"); continue; }
    if (web.unlimited) { skip("Stock ilimitado en la web: cargale lo que hay en el depósito (se consigue del proveedor) o sacale el ilimitado"); continue; }
    // "Se consigue del proveedor": Mercado Libre va a mostrar el depósito + el colchón, casi nunca coincide. Uno por uno.
    if (web.counted) { skip(`Se consigue del proveedor (depósito ${web.qty} + colchón ${web.buffer}): se activa con su botón`); continue; }
    if (!Number.isInteger(p.lastRead?.qty)) { skip("Todavía no se leyó en Mercado Libre: probá en unos minutos"); continue; }
    const row = { ...base, web: web.qty, ml: p.lastRead.qty, target: mlTarget(web.qty, p), readAt: p.lastReadAt };
    (row.ml === row.target ? match : differ).push(row);
  }
  const byTitle = (a, b) => String(a.title).localeCompare(String(b.title), "es");
  const account = await prisma.mlAccount.findFirst({ select: { mode: true } });
  return { ok: true, mode: account?.mode || "APAGADO", match: match.sort(byTitle), differ: differ.sort(byTitle), skipped: skipped.sort(byTitle) };
}

/**
 * Activa. items: [{ poolId, number? }] (o solo los ids). Sin number, se activa con el número de la web y solo
 * si coincide con Mercado Libre. Con number (pedido del dueño, 09/12/2026: "la opción de escribirlo a mano
 * aunque coincidan"), queda ese número en los dos lados, coincidan o no: es "Otro número" de la ventana de
 * Activar. En los packs el número es en unidades de la web.
 */
async function apply(itemsRaw, actor, rawCtx = {}) {
  const bad = { ok: false, status: 400, error: `Mandá entre 1 y ${MAX_PER_CALL} vínculos por vez` };
  if (!Array.isArray(itemsRaw) || !itemsRaw.length || itemsRaw.length > MAX_PER_CALL) return bad;
  const items = [];
  for (const raw of itemsRaw) {
    const obj = raw && typeof raw === "object" ? raw : { poolId: raw };
    const poolId = typeof obj.poolId === "number" ? obj.poolId : parseInt(obj.poolId, 10);
    if (!Number.isInteger(poolId) || poolId <= 0) return bad;
    let number = null;
    if (obj.number != null && String(obj.number).trim() !== "") {
      const s = String(obj.number).trim();
      if (!/^\d{1,5}$/.test(s)) return { ok: false, status: 400, error: "El número tiene que ser un entero entre 0 y 99999" };
      number = s;
    }
    items.push({ poolId, number });
  }
  if (new Set(items.map((x) => x.poolId)).size !== items.length) return bad;

  const ctx = makeCtx(rawCtx);
  const results = [];
  for (let i = 0; i < items.length; i++) {
    if (i && ctx.sleep) await ctx.sleep(300); // de a uno: Mercado Libre frena las ráfagas
    const { poolId, number } = items[i];
    const body = number !== null ? { choice: "number", number } : { choice: "web", onlyIfMatch: true };
    const r = await mlPools.activatePool(poolId, body, actor, rawCtx);
    results.push(r.ok ? { poolId, ok: true, number: r.number } : { poolId, ok: false, error: r.error });
  }
  return { ok: true, activated: results.filter((r) => r.ok).length, results };
}

module.exports = { plan, apply, MAX_PER_CALL };
