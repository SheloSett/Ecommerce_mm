// Devoluciones de Mercado Libre (14/12/2026): leer la devolución de cada venta devuelta, el botón «¿Llegó bien?» que
// devuelve el stock, y los surtidos de una venta cancelada antes de salir. Las reglas están en mlReturnRules.js.
//
// Lo que pidió el dueño: un botón en la venta devuelta que pregunta si llegó bien, por cada producto y cuántos (de
// entrada, lo que tenía que volver); lo que no llegó bien no se suma; la venta queda resaltada hasta revisarla. Y que
// un surtido ya descontado vuelva solo si la venta se cancela antes de salir («deshacer a mano no me sirve»).
//
// Cuándo se SUMA al stock lo que llegó bien: solo si la web había descontado esa venta. Si el vínculo se activó
// después de la venta (o no comparte stock), el número de la web no bajó con ella: sumarle lo devuelto lo contaría
// dos veces. En ese caso queda anotado cuántos llegaron bien (para la ganancia) y se dice por qué no se sumó.
const prisma = require("../../lib/prisma");
const api = require("./mlApi");
const R = require("./mlReturnRules");

const stockService = () => require("../stock.service");
const mlSales = () => require("./mlSales"); // se pide al usarlo: mlSales también usa este archivo

const RETURN_DAYS = 90;                     // se siguen las devoluciones de las ventas de los últimos 90 días
const RECHECK_MS = 30 * 60 * 1000;          // una devolución en camino: cada media hora
const RETRY_MS = 15 * 60 * 1000;            // si la lectura falló: cada 15 minutos
const NONE_RECHECK_MS = 6 * 60 * 60 * 1000; // sin devolución (el comprador se quedó con el producto): cada 6 horas, por si aparece

const ms = (v) => { const t = v ? new Date(v).getTime() : NaN; return Number.isNaN(t) ? 0 : t; };
const str = (v, max = 200) => String(v ?? "").slice(0, max);

/**
 * ¿Hay que (volver a) leer la devolución de esta venta? openMs: al abrir la venta en el panel se relee antes (cada
 * openMs) para que se vea lo último.
 */
function returnDue(s, now, { openMs = null } = {}) {
  if (!R.isReturnCase(s)) return false;
  if (ms(s.dateCreated) < now.getTime() - RETURN_DAYS * 86400000) return false;
  const r = s.returnInfo;
  if (!r) return true;
  const since = now.getTime() - ms(r.at);
  const every = (x) => since >= (openMs != null ? Math.min(openMs, x) : x);
  if (r.error) return every(RETRY_MS);
  if (r.none) return every(NONE_RECHECK_MS);
  if (r.ret && R.RETURN_FINAL.has(r.ret.status) && (!r.ret.shipmentId || r.ret.shipCost)) return false;
  return every(RECHECK_MS);
}

/**
 * Lee la devolución de una venta. → { data: returnInfo, limited }. Si falla, se conserva lo que ya se sabía y queda
 * el motivo (nunca se guarda "no hay devolución" por una falla). Lo que se contestó en «¿Llegó bien?» no se toca.
 */
async function fetchReturn(token, sale, sellerId, ctx) {
  const opts = { fetchImpl: ctx.fetchImpl };
  const prev = sale.returnInfo && typeof sale.returnInfo === "object" ? sale.returnInfo : {};
  const at = ctx.now().toISOString();
  const failed = (r, what) => ({ data: { ...prev, at, error: str(`${what}: ${r.message}`) }, limited: r.kind === "rate_limit" ? r : null });
  const done = (data) => ({ data: { ...(prev.check ? { check: prev.check } : {}), at, ok: at, error: null, ...data }, limited: null });

  const c = await api.searchClaimsByOrder(token, sale.orderId, opts);
  if (!c.ok) return failed(c, "No se pudieron leer los reclamos en Mercado Libre");
  const claims = (Array.isArray(c.data?.data) ? c.data.data : [])
    .filter((x) => x?.type === "returns" || (Array.isArray(x?.related_entities) && x.related_entities.includes("return")));
  if (!claims.length) return done({ none: true, claimId: null, ret: null });
  const claim = claims.sort((a, b) => str(b.date_created).localeCompare(str(a.date_created)))[0];
  const r = await api.getClaimReturn(token, claim.id, opts);
  if (!r.ok && r.kind === "not_found") return done({ none: true, claimId: String(claim.id), ret: null });
  if (!r.ok) return failed(r, "No se pudo leer la devolución en Mercado Libre");
  const ret = { ...R.returnFromApi(r.data), shipCost: null };
  if (ret.shipmentId) {
    const k = await api.getShipmentCosts(token, ret.shipmentId, opts);
    if (!k.ok) {
      // Lo que costó el envío de vuelta todavía no se sabe: lo que te deja queda «calculando» y se reintenta
      const f = failed(k, "No se pudo leer lo que costó el envío de vuelta");
      return { data: { ...f.data, none: false, claimId: String(claim.id), ret: { ...ret, shipCost: prev.ret?.shipCost ?? null } }, limited: f.limited };
    }
    ret.shipCost = R.returnShipCost(k.data, sellerId);
  }
  return done({ none: false, claimId: String(claim.id), ret });
}

/**
 * Lee las devoluciones pendientes (las que nunca se leyeron primero), hasta budget lecturas. Desde la carga de
 * ventas (mlSales.sync), con lo que sobra de su cupo. → { used, limited }.
 */
async function refreshReturns(token, sellerId, ctx, budget) {
  if (budget <= 0) return { used: 0, limited: null };
  const now = ctx.now();
  const rows = await prisma.mlSale.findMany({
    where: { status: "cancelled", shippingId: { not: null }, dateCreated: { gte: new Date(now.getTime() - RETURN_DAYS * 86400000) } },
    orderBy: { dateCreated: "desc" }, take: 500,
  });
  const due = rows.filter((s) => returnDue(s, now)).sort((a, b) => ms(a.returnInfo?.at) - ms(b.returnInfo?.at)).slice(0, budget);
  let used = 0;
  for (const s of due) {
    const d = await fetchReturn(token, s, sellerId, ctx);
    used++;
    await saveReturnInfo(s.orderId, d.data);
    if (d.limited) return { used, limited: d.limited };
    await ctx.sleep?.(150);
  }
  return { used, limited: null };
}

// Guarda lo leído sin pisar lo que se contestó en «¿Llegó bien?» mientras tanto (se relee la venta).
async function saveReturnInfo(orderId, data) {
  const fresh = await prisma.mlSale.findUnique({ where: { orderId }, select: { returnInfo: true } });
  const check = fresh?.returnInfo?.check;
  await prisma.mlSale.update({ where: { orderId }, data: { returnInfo: { ...data, ...(check ? { check } : {}) } } });
}

// ── Qué se suma al stock (y si no, por qué) ──

// La publicación de cada línea con su pozo (vínculo con la web).
async function poolsOf(items) {
  const ids = [...new Set(items.map((it) => it.itemId).filter(Boolean))];
  if (!ids.length) return items.map(() => null);
  const listings = await prisma.mlListing.findMany({ where: { itemId: { in: ids } } });
  const poolIds = [...new Set(listings.map((l) => l.poolId).filter(Boolean))];
  const pools = poolIds.length ? await prisma.mlPool.findMany({ where: { id: { in: poolIds } } }) : [];
  return items.map((it) => {
    const l = listings.find((x) => x.itemId === it.itemId && x.variationId === (it.variationId || "")) || listings.find((x) => x.itemId === it.itemId);
    return l ? pools.find((p) => p.id === l.poolId) || null : null;
  });
}

const dayText = (d) => new Date(ms(d) - 3 * 3600 * 1000).toISOString().slice(0, 10).split("-").reverse().join("/");

/**
 * Para cada línea de una venta devuelta (con sus productos ya pegados: attachProducts): cuántas vuelven (en unidades de
 * la web), si se suma al stock y, si no, por qué. Assorted: las variantes que se habían descontado.
 */
async function stockPlan(sale) {
  const items = Array.isArray(sale.items) ? sale.items : [];
  const pools = await poolsOf(items);
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const p = it.product;
    const per = Math.max(1, p?.unitsPerSale || 1);
    const back = R.returnQtyOf(sale, i) * per;
    const base = { index: i, expected: back, unitsPerSale: per };
    if (!p) { out.push({ ...base, add: false, why: "no está vinculado con un producto de la web" }); continue; }
    if (p.assorted) {
      if (!Array.isArray(it.picked)) { out.push({ ...base, add: false, why: "el surtido nunca se descontó de la web" }); continue; }
      // Lo que se descontó por variante; si vuelve todo, de entrada vuelve eso mismo
      const full = back === it.quantity * per;
      out.push({ ...base, add: true, productId: p.id, assorted: true, variants: it.picked.map((v) => ({ variantId: v.variantId, label: v.label, picked: v.qty, expected: full ? v.qty : 0 })) });
      continue;
    }
    const pool = pools[i];
    if (!pool?.active) { out.push({ ...base, add: false, why: "el vínculo con la web no comparte el stock con Mercado Libre (si hace falta, sumalo a mano)" }); continue; }
    // Activado después de la venta: el número de la web se eligió al activar (ya sin esta venta)
    const act = await prisma.mlCycle.findFirst({ where: { poolId: pool.id, kind: "VINCULO" }, orderBy: { createdAt: "desc" } });
    if (act && ms(act.createdAt) > ms(sale.dateCreated)) {
      out.push({ ...base, add: false, why: `cuando se vendió, el stock de la web todavía no descontaba las ventas de Mercado Libre (el vínculo se activó el ${dayText(act.createdAt)}): sumalo a mano si no lo contaste` });
      continue;
    }
    out.push({ ...base, add: true, productId: p.id, variantId: p.variantId || null });
  }
  return out;
}

/**
 * Desde la venta, ¿Mercado Libre ya le sumó unidades a la publicación (y la web lo copió)? Si fue por esta
 * devolución, sumarlas de nuevo las contaría dos veces: se avisa en la ventana. → [{ index, qty, at }]
 */
async function mlAddedSince(sale, plan) {
  const from = ms(sale.returnInfo?.ret?.createdAt) || ms(sale.lastUpdated) || ms(sale.dateCreated);
  const out = [];
  for (const line of plan) {
    if (!line.add || line.assorted) continue;
    const moves = await prisma.stockMovement.findMany({ where: { productId: line.productId, variantId: line.variantId ?? null, reason: "CAMBIO_ML", createdAt: { gte: new Date(from) } }, take: 50 });
    const qty = moves.filter((m) => m.reason === "CAMBIO_ML" && m.delta > 0 && (m.variantId ?? null) === (line.variantId ?? null) && ms(m.createdAt) >= from).reduce((a, m) => a + m.delta, 0);
    if (qty > 0) out.push({ index: line.index, qty });
  }
  return out;
}

const bad = (status, error) => ({ ok: false, status, error });

/**
 * «¿Llegó bien?»: cuántos llegaron bien de cada línea. body.lines: [{ index, ok }] y, en un surtido descontado,
 * [{ index, variants: [{ variantId, ok }] }]. Hay que contestar todas las líneas. Suma al stock lo que llegó bien
 * (si corresponde, ver stockPlan) y deja anotado quién y cuándo. Una sola vez por venta.
 */
async function checkReturn(orderId, body, actor) {
  if (!api.isId("order", String(orderId || ""))) return bad(404, "No existe esa venta");
  const row = await prisma.mlSale.findUnique({ where: { orderId: String(orderId) } });
  if (!row) return bad(404, "No existe esa venta");
  if (!R.isReturnCase(row)) return bad(409, "Esta venta no está devuelta");
  if (R.comesBack(row) !== true) return bad(409, R.comesBack(row) === false ? "En esta venta no vuelve nada: el comprador se quedó con el producto" : "Todavía no se sabe si vuelve el producto: probá en unos minutos");
  if (row.returnInfo?.check) return bad(409, "Esta devolución ya se revisó");
  const sale = (await mlSales().attachProducts([row]))[0];
  const plan = await stockPlan(sale);
  const given = Array.isArray(body?.lines) ? body.lines : [];

  const lines = [];
  for (const line of plan) {
    const g = given.find((x) => parseInt(x?.index, 10) === line.index);
    if (!g) return bad(400, "Falta contestar cuántos llegaron bien de algún producto");
    if (line.assorted) {
      const variants = [];
      for (const v of line.variants) {
        const gv = (Array.isArray(g.variants) ? g.variants : []).find((x) => parseInt(x?.variantId, 10) === v.variantId);
        const ok = Number(gv?.ok);
        if (!gv || !Number.isInteger(ok) || ok < 0 || ok > v.picked) return bad(400, `${v.label}: tienen que ser entre 0 y ${v.picked}`);
        variants.push({ variantId: v.variantId, label: v.label, picked: v.picked, ok });
      }
      const ok = variants.reduce((a, v) => a + v.ok, 0);
      if (ok > line.expected) return bad(400, `Del surtido volvieron ${line.expected}: no pueden llegar bien más`);
      lines.push({ index: line.index, expected: line.expected, unitsPerSale: line.unitsPerSale, ok, variants, add: true });
      continue;
    }
    const ok = Number(g.ok);
    if (!Number.isInteger(ok) || ok < 0 || ok > line.expected) return bad(400, `Tienen que ser entre 0 y ${line.expected}`);
    // skip: ya se sumaron en Mercado Libre (y la web las copió): llegaron bien, pero no se suman de nuevo
    const skip = line.add && g.skip === true;
    const why = skip ? "ya estaban sumadas desde Mercado Libre" : line.why;
    lines.push({ index: line.index, expected: line.expected, unitsPerSale: line.unitsPerSale, ok, add: line.add && !skip, ...(line.add && !skip ? {} : { why }) });
  }

  const stock = stockService();
  const units = [];
  for (const [i, l] of lines.entries()) {
    const p = plan[i];
    if (!l.add || !l.ok) continue;
    if (p.assorted) for (const v of l.variants) { if (v.ok) units.push({ productId: p.productId, variantId: v.variantId, qty: v.ok, line: l }); }
    else units.push({ productId: p.productId, variantId: p.variantId, qty: l.ok, line: l });
  }
  const at = new Date().toISOString();
  let already = false;
  await stock.transaction(async (tx) => {
    // Con la venta releída adentro: dos clics a la vez no suman dos veces
    const fresh = await tx.mlSale.findUnique({ where: { orderId: row.orderId } });
    if (fresh?.returnInfo?.check) { already = true; return; }
    if (units.length) await stock.lockUnits(tx, units.map((u) => ({ productId: u.productId, variantId: u.variantId ?? null })));
    for (const l of lines) if (l.add) l.added = 0; // cuánto se sumó de verdad al stock de la web
    for (const u of units) {
      const r = await stock.adjustStock({
        productId: u.productId, variantId: u.variantId ?? undefined, delta: u.qty, reason: stock.REASONS.DEVOLUCION_ML,
        ref: { type: "ml", id: row.orderId }, actor: actor || "Panel", note: `Volvió de una devolución de Mercado Libre (venta ${row.orderId}): llegaron bien ${u.qty}`, tx,
      });
      if (r.ok) u.line.added += u.qty;
      else u.line.why = r.skipped === "unlimited" ? "el producto de la web tiene stock ilimitado" : "no se encontró el producto de la web";
    }
    const check = { at, by: actor ? str(actor, 120) : null, lines: lines.map(({ add, ...l }) => l) };
    await tx.mlSale.update({ where: { orderId: row.orderId }, data: { returnInfo: { ...(fresh.returnInfo || {}), check } } });
  });
  if (already) return bad(409, "Esta devolución ya se revisó");
  if (units.some((u) => u.line.variants)) require("./mlAssorted").kick(); // Mercado Libre recibe la suma nueva
  const after = await prisma.mlSale.findUnique({ where: { orderId: row.orderId } });
  return { ok: true, check: after.returnInfo.check };
}

/**
 * Surtidos de una venta cancelada ANTES de salir (14/12/2026, el dueño: «deshacer a mano no me sirve»): lo que se
 * había descontado vuelve solo. Solo con el envío cancelado (si salió, vuelve por «¿Llegó bien?»). No lanza.
 */
async function undoCancelledAssorted(actor = "Mercado Libre (venta cancelada)") {
  let n = 0;
  try {
    const rows = await prisma.mlSale.findMany({ where: { status: "cancelled", shippingId: { not: null } } });
    for (const s of rows) {
      if (s.shipping?.status !== "cancelled") continue;
      const items = Array.isArray(s.items) ? s.items : [];
      for (let i = 0; i < items.length; i++) {
        if (!Array.isArray(items[i].picked)) continue;
        const r = await mlSales().undoAssorted(s.orderId, i, actor, { reason: "CANCELACION", note: `Venta de Mercado Libre ${s.orderId} cancelada antes de salir: vuelve el surtido` });
        if (r.ok) n++;
        else console.error(`[mercadolibre] no se pudo devolver el surtido de la venta cancelada ${s.orderId}: ${r.error}`);
      }
    }
  } catch (err) {
    console.error("[mercadolibre] surtidos de ventas canceladas:", err.message);
  }
  return n;
}

module.exports = { returnDue, fetchReturn, refreshReturns, saveReturnInfo, stockPlan, mlAddedSince, checkReturn, undoCancelledAssorted, RETURN_DAYS };
