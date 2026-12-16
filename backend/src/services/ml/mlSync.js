// Motor de la sincronización de stock con Mercado Libre: una pasada por unidad de la página (producto
// sin variantes, o variante), con todos sus pozos. Las reglas están en mlRules.js; acá se lee, se aplica
// y se escribe.
//
// Una pasada:
//   1. Lee cada pozo de la unidad en Mercado Libre (fuera de cualquier transacción).
//   2. En UNA transacción, con la fila de la unidad bloqueada: aplica a la página lo que cambió en
//      Mercado Libre (como movimientos VENTA_ML / CAMBIO_ML del historial) y guarda el estado de cada pozo.
//   3. Si la página quedó con otro número que Mercado Libre, se lo escribe, pero solo si el pozo está
//      quieto: relee justo antes y, si cambió algo, lo deja para la próxima pasada. Antes de llamar deja
//      anotado qué va a escribir, así un corte en el medio se puede cerrar después (ver mlRules.js).
//
// Pozos según su estado:
//   - activo (comparte stock): se sincroniza en modo ACTIVO; en OBSERVAR y APAGADO queda congelado (no
//     se lee), así al volver a ACTIVO aplica todo lo que pasó en el medio.
//   - vinculado sin activar: solo se observa (se anota en la bitácora lo que habría pasado).
//   - REVISAR, ROTO, CERRADO: frenado hasta que alguien lo resuelva desde el panel.
//   - ERROR: se sigue leyendo y copiando lo de Mercado Libre, pero no se le escribe.
// Nada de esto corre sin ML_SYNC_ENABLED=1 (lo controla mlAuth.getAccessToken).
const prisma = require("../../lib/prisma");
const stock = require("../stock.service");
const { reportError } = require("../errorAlerts.service");
const { variationWritesStopped, stopVariationWrites } = require("./mlVariationGuard");
const rules = require("./mlRules");
const adapter = require("./mlAdapter");
const { getAccessToken, ACCOUNT_ID } = require("./mlAuth");
const { mlConfig } = require("./mlConfig");
const { DbNull } = require("./mlJson");
const { isCounted } = require("../../utils/depotStock");

const ACTOR = "Mercado Libre";
const FROZEN = new Set(["REVISAR", "ROTO", "CERRADO"]);

// Candado de los pozos: una pasada de una unidad y las acciones del panel sobre un pozo (activar,
// vincular, resolver) corren de a una. Sin esto, una pasada que leyó el pozo antes de que el admin lo
// activara podía guardar encima un estado viejo. Es en memoria porque el backend es un solo proceso.
// El trabajador lo toma de a una unidad, así una acción del panel espera como mucho esa unidad.
let lockChain = Promise.resolve();
function withLock(fn) {
  const run = lockChain.then(() => fn());
  lockChain = run.catch(() => {});
  return run;
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Reserva de la próxima revisión mientras dura una pasada: si la pasada se corta en el medio (token,
// 429, error, reinicio), el pozo se vuelve a mirar a lo sumo en este tiempo, sin esperar al barrido.
const LEASE_MS = 2 * 60 * 1000;

function makeCtx(ctx = {}) {
  // sleep: pausa entre pedidos seguidos a Mercado Libre (las ráfagas reciben 429). Los tests pasan null.
  return { now: () => new Date(), fetchImpl: undefined, sleep: realSleep, cfg: mlConfig(), opts: rules.DEFAULTS, ...ctx };
}

function backoffMs(attempts) {
  return Math.min(30 * 60 * 1000, 30 * 1000 * 2 ** Math.max(0, attempts - 1));
}

const clip = (text, max = 300) => (text == null ? null : String(text).slice(0, max));
const unitLabel = (unit) => (unit.variantId ? `variante #${unit.variantId} del producto #${unit.productId}` : `producto #${unit.productId}`);

async function log(db, poolId, kind, data = {}) {
  await db.mlCycle.create({ data: { poolId, kind, ...data, detail: clip(data.detail, 500), result: clip(data.result, 120) } });
}

async function noteAccountError(message, ctx) {
  await prisma.mlAccount.update({ where: { id: ACCOUNT_ID }, data: { lastError: clip(message), lastErrorAt: ctx.now() } });
}

// 429: se frena TODA la cuenta un rato, cada vez más largo (1, 2, 4... minutos, hasta una hora).
async function brake(ctx, retryAfterMs) {
  const account = await prisma.mlAccount.findUnique({ where: { id: ACCOUNT_ID } });
  const level = (account?.pauseLevel || 0) + 1;
  const wait = Math.min(60 * 60 * 1000, Math.max(retryAfterMs || 0, 60 * 1000 * 2 ** (level - 1)));
  await prisma.mlAccount.update({
    where: { id: ACCOUNT_ID },
    data: { pauseLevel: level, pausedUntil: new Date(ctx.now().getTime() + wait), lastError: "Mercado Libre pidió bajar el ritmo (429): se frena un rato", lastErrorAt: ctx.now() },
  });
  return wait;
}

// Para los mails: qué publicaciones son. Hasta el 16/12/2026 decían solo «UP:MLAU…» y el dueño no sabía cuál era.
async function poolText(pool) {
  try {
    const rows = await prisma.mlListing.findMany({ where: { poolId: pool.id }, select: { itemId: true, title: true }, take: 20 });
    const names = [...new Map(rows.map((l) => [l.itemId, `${l.itemId} «${l.title}»`])).values()];
    return names.length ? `${pool.key} (${names.slice(0, 3).join(", ")}${names.length > 3 ? " y otras" : ""})` : pool.key;
  } catch (err) {
    console.error("[ml] nombre del pozo para el aviso:", err);
    return `${pool.key} (no se pudo leer qué publicación es)`;
  }
}
// Lo que tiene que hacer el dueño cuando Mercado Libre tiene la publicación en revisión
const REVIEW_HINT = "Entrá a la publicación en Mercado Libre: a veces pide corregir algo (fotos, título, marca). Mientras esté en revisión no se le cambia el stock; cuando Mercado Libre la libere, sigue sola.";

// Qué hacer con un pozo que no se pudo leer. Devuelve true si hay que cortar toda la pasada.
async function readFailed(pool, r, ctx) {
  const now = ctx.now();
  if (r.kind === "rate_limit") { await brake(ctx, r.retryAfterMs); return true; }
  if (r.kind === "auth" || r.kind === "not_connected" || r.kind === "disabled") { await noteAccountError(r.message, ctx); return true; }
  if (r.kind === "closed") {
    await prisma.mlPool.update({ where: { id: pool.id }, data: { status: "CERRADO", lastError: clip(r.message), nextAttemptAt: null } });
    await log(prisma, pool.id, "ERROR", { result: "CERRADO", detail: r.message });
    return false;
  }
  if (r.kind === "foreign" || r.kind === "regrouped") {
    await prisma.mlPool.update({
      where: { id: pool.id },
      data: { status: "REVISAR", lastError: clip(r.message), review: { reason: r.message, at: now.toISOString() }, nextAttemptAt: null },
    });
    await log(prisma, pool.id, "REVISAR", { result: r.kind, detail: r.message });
    reportError("mercadolibre", `Pozo ${await poolText(pool)} frenado: ${r.message}`);
    return false;
  }
  // Corte, error de Mercado Libre, respuesta rara o publicaciones que no coinciden: reintentar más tarde.
  const attempts = (pool.attempts || 0) + 1;
  await prisma.mlPool.update({
    where: { id: pool.id },
    data: { attempts, nextAttemptAt: new Date(now.getTime() + backoffMs(attempts)), lastError: clip(r.message) },
  });
  if (attempts === 6) {
    const review = Object.values(r.statuses || {}).includes("under_review");
    reportError("mercadolibre", `No se puede leer el pozo ${await poolText(pool)} hace rato: ${r.message}${review ? `. ${REVIEW_HINT}` : ""}`);
  }
  return false;
}

// Lee un pozo, renovando el token una vez si Mercado Libre dice que no sirve.
async function readOne(pool, account, tokenBox, ctx, saveStatuses = false) {
  const members = await prisma.mlListing.findMany({ where: { poolId: pool.id } });
  const args = { pool, members, expectedUserId: account.mlUserId, fetchImpl: ctx.fetchImpl, sleep: ctx.sleep };
  let r = await adapter.readPool({ token: tokenBox.token, ...args });
  if (!r.ok && r.kind === "auth") {
    const again = await getAccessToken({ now: ctx.now, cfg: ctx.cfg, fetchImpl: ctx.fetchImpl, force: true });
    if (!again.ok) return again;
    tokenBox.token = again.token;
    r = await adapter.readPool({ token: tokenBox.token, ...args });
  }
  if (saveStatuses && r.statuses) {
    for (const member of members) {
      const status = r.statuses[adapter.memberKey(member)];
      if (status && status !== member.status) {
        await prisma.mlListing.updateMany({
          where: { id: member.id, poolId: pool.id, updatedAt: member.updatedAt, status: member.status },
          data: { status },
        });
      }
    }
  }
  return r;
}

// ── Packs (09/12/2026) ──
// Una publicación puede ser un pack: una venta suya son pool.unitsPerSale unidades del producto de la página
// ("Pack X5 Cable" = 5 cables). Mercado Libre cuenta packs; la página, unidades sueltas. Todo lo que el motor
// lee de Mercado Libre (ventas, cambios, el número más bajo de un REVISAR) se multiplica por las unidades del
// pack antes de aplicarlo a la página, y lo que se le escribe a Mercado Libre es la página dividida por esas
// unidades, redondeado para abajo (con 23 cables hay 4 packs). Con unitsPerSale = 1 no cambia nada.
// Varias publicaciones (el cable suelto y su pack) pueden compartir el stock del mismo producto: cada una
// es un pozo de esa unidad y todas se escriben con su propio número.
const per = (pool) => Math.max(1, Number.isInteger(pool?.unitsPerSale) ? pool.unitsPerSale : 1);
// buffer: el colchón de los que "se consiguen del proveedor" (10/12/2026, utils/depotStock.js). Mercado Libre
// muestra lo del depósito (nunca menos de 0) + el colchón: cuando el depósito llega a 0 sigue mostrando el
// colchón y sigue vendiendo; cada venta baja el depósito (negativo = a comprar) y se le vuelve a escribir el
// colchón. Con buffer 0 (todos los demás) es lo de siempre.
const mlTarget = (webQty, pool, buffer = 0) => Math.floor(Math.max(0, webQty) / per(pool)) + (Number.isInteger(buffer) && buffer > 0 ? buffer : 0);

// Stock actual de la unidad: { qty, unlimited, buffer }, o { missing } si no existe o el producto tiene variantes.
// "Se consigue del proveedor" no cuenta como ilimitado acá: qty es lo del depósito y buffer el colchón.
const stockOf = (row) => (isCounted(row)
  ? { qty: row.stock, unlimited: false, buffer: row.depotBuffer, counted: true }
  : { qty: row.stock, unlimited: !!row.stockUnlimited, buffer: 0, counted: false });
async function webStock(unit, db = prisma) {
  if (unit.variantId) {
    const v = await db.productVariant.findUnique({ where: { id: unit.variantId } });
    if (!v || v.productId !== unit.productId) return { missing: true };
    return stockOf(v);
  }
  const p = await db.product.findUnique({ where: { id: unit.productId } });
  if (!p) return { missing: true };
  const variants = await db.productVariant.count({ where: { productId: unit.productId } });
  if (variants > 0) return { missing: true, reason: "El producto ahora tiene variantes: hay que vincular cada variante" };
  return stockOf(p);
}

/**
 * Una pasada para una unidad ({ productId, variantId }). ctx: { now, fetchImpl, sleep, cfg, opts }.
 * Devuelve un resumen para la bitácora del trabajador y los tests.
 */
function syncUnit(unit, rawCtx = {}) {
  return withLock(() => syncUnitLocked(unit, makeCtx(rawCtx)));
}

async function syncUnitLocked(unit, ctx) {
  const account = await prisma.mlAccount.findUnique({ where: { id: ACCOUNT_ID } });
  if (!account || account.mode === "APAGADO" || account.status !== "CONECTADA") return { skipped: "apagado" };
  if (account.pausedUntil && account.pausedUntil > ctx.now()) return { skipped: "frenada" };

  const pools = await prisma.mlPool.findMany({ where: { productId: unit.productId, variantId: unit.variantId ?? null } });
  // Un surtido (assorted) va con el producto entero y no se sincroniza: se descuenta a mano en cada venta.
  const open = pools.filter((p) => !FROZEN.has(p.status) && !p.assorted);
  const syncing = account.mode === "ACTIVO" ? open.filter((p) => p.active) : [];
  const observed = open.filter((p) => !p.active);
  const all = [...syncing, ...observed];
  if (!all.length) return { skipped: "sin_pozos" };

  // Se baja la marca al empezar (un aviso que llegue durante la pasada vuelve a marcar y no se pierde) y
  // se reserva una revisión dentro de LEASE_MS: si la pasada se corta, el pozo no queda olvidado. Los
  // caminos que terminan bien la reemplazan por la que corresponda.
  await prisma.mlPool.updateMany({
    where: { id: { in: all.map((p) => p.id) } },
    data:  { dirty: false, nextAttemptAt: new Date(ctx.now().getTime() + LEASE_MS) },
  });

  const t = await getAccessToken({ now: ctx.now, cfg: ctx.cfg, fetchImpl: ctx.fetchImpl });
  if (!t.ok) { await noteAccountError(t.message, ctx); return { skipped: "token" }; }
  const tokenBox = { token: t.token };

  // 1. Leer.
  const reads = new Map();
  for (const pool of all) {
    const r = await readOne(pool, account, tokenBox, ctx, true);
    if (!r.ok) {
      if (await readFailed(pool, r, ctx)) return { stopped: r.kind };
      continue;
    }
    reads.set(pool.id, { snap: { qty: r.qty, sold: r.sold }, target: r.target });
  }

  const summary = { observed: 0, applied: 0, written: 0, waiting: 0, review: 0 };

  // 2a. Los que solo se observan: bitácora y nada más.
  for (const pool of observed) {
    const rd = reads.get(pool.id);
    if (!rd) continue;
    const now = ctx.now();
    const o = rules.observe(pool, rd.snap);
    if (o.changed) {
      const web = await webStock(unit);
      const webBefore = Number.isInteger(web.qty) ? web.qty : null;
      await log(prisma, pool.id, "OBSERVA", {
        readQty: rd.snap.qty, delta: o.dq, webBefore,
        webAfter: webBefore !== null && !web.unlimited ? (web.counted ? webBefore + o.dq * per(pool) : Math.max(0, webBefore + o.dq * per(pool))) : null,
        detail: `Mercado Libre: ${pool.agreed} → ${rd.snap.qty}` + (o.ds ? ` (vendidos +${o.ds})` : "") + ". Sin escribir: el vínculo no está activo.",
      });
      summary.observed++;
    }
    await prisma.mlPool.update({
      where: { id: pool.id },
      data: { agreed: rd.snap.qty, agreedSold: rd.snap.sold, ...rules.afterRead(pool, rd.snap, now), attempts: 0, lastError: null, nextAttemptAt: null, lastSyncAt: now },
    });
  }

  // 2b. Los que comparten stock: decidir y aplicar en una transacción.
  const now = ctx.now();
  const plans = [];
  for (const pool of syncing) {
    const rd = reads.get(pool.id);
    if (!rd) continue;
    plans.push({ pool, ...rd, d: rules.decide(pool, rd.snap, now, ctx.opts), book: rules.afterRead(pool, rd.snap, now) });
  }
  if (!plans.length) return summary;

  const outcome = await stock.transaction(async (tx) => {
    await stock.lockUnits(tx, [unit]);
    const web = await webStock(unit, tx);
    if (web.missing) {
      for (const p of plans) {
        await tx.mlPool.update({ where: { id: p.pool.id }, data: { status: "ROTO", lastError: web.reason || `Ya no existe la ${unitLabel(unit)}`, nextAttemptAt: null } });
        await log(tx, p.pool.id, "ERROR", { result: "ROTO", detail: web.reason || "La unidad vinculada ya no existe" });
      }
      return { broken: true };
    }

    const unitArgs = { productId: unit.productId, variantId: unit.variantId ?? undefined };
    const keys = plans.map((p) => p.pool.key).join(",");
    let current = web.qty;
    let shortfall = 0;
    // En unidades de la página: lo de cada pozo por las unidades de su pack (ver "Packs" arriba).
    const sales = plans.reduce((s, p) => s + (p.d.kind === "apply" ? p.d.sales * per(p.pool) : 0), 0);
    const other = plans.reduce((s, p) => s + (p.d.kind === "apply" ? p.d.other * per(p.pool) : 0), 0);
    const conservative = plans.reduce((s, p) => s + (p.d.kind === "review" ? p.d.conservative * per(p.pool) : 0), 0);

    if (!web.unlimited) {
      const move = async (delta, reason, note) => {
        const r = await stock.adjustStock({ ...unitArgs, delta, reason, ref: { type: "ml", id: keys }, actor: ACTOR, note, tx });
        if (r.ok) { current = r.after; shortfall += r.shortfall || 0; }
      };
      if (sales > 0) await move(-sales, stock.REASONS.VENTA_ML, sales === 1 ? "Venta en Mercado Libre" : `${sales} unidades vendidas en Mercado Libre`);
      if (other !== 0) await move(other, stock.REASONS.CAMBIO_ML, "Cambio hecho en Mercado Libre (carga a mano, cancelación o publicador)");
      if (conservative < 0) await move(conservative, stock.REASONS.CAMBIO_ML, "Número más bajo mientras se revisa una diferencia con Mercado Libre");
    }

    const reviews = [];
    for (const p of plans) {
      const { pool, snap, d, book } = p;
      // Si después hay que escribirle, la reserva de revisión (LEASE_MS) sigue hasta que la escritura se
      // resuelva: si la relectura o la escritura se cortan, el pozo no queda olvidado.
      // Solo un pozo OK se escribe (writeIfNeeded saltea los demás). Antes no se miraba el estado y un pozo
      // en ERROR que difería quedaba con una revisión reservada cada 2 minutos para siempre (revisión 30/11).
      const willWrite = pool.status === "OK" && !web.unlimited && mlTarget(current, pool, web.buffer) !== snap.qty && ["apply", "same", "baseline"].includes(d.kind);
      const data = {
        ...book, attempts: 0, lastError: web.unlimited ? "Stock ilimitado en la página: no se sincroniza" : null,
        nextAttemptAt: willWrite ? new Date(now.getTime() + LEASE_MS) : null, lastSyncAt: now,
      };
      if (d.kind === "apply" || d.kind === "same" || d.kind === "baseline") {
        Object.assign(data, { agreed: snap.qty, agreedSold: snap.sold, heldQty: null, heldAt: null });
        // Se cierra la escritura; writeBase y writeStartedAt quedan para descartar lecturas viejas (mlRules).
        if (d.afterWrite) Object.assign(data, { writeTarget: null, writeOutcome: null });
        if (d.kind === "apply" && (d.sales || d.other || d.afterWrite)) {
          await log(tx, pool.id, "APLICA", {
            readQty: snap.qty, delta: (-d.sales + d.other) * per(pool), webBefore: web.qty, webAfter: web.unlimited ? null : current,
            result: d.afterWrite ? "cierre de escritura" : "cambio en Mercado Libre",
            detail: `Mercado Libre: ${d.afterWrite ? `escrito ${pool.writeTarget}` : pool.agreed} → ${snap.qty}; ventas ${d.sales}, otros ${d.other}` + (per(pool) > 1 ? ` (pack de ${per(pool)}: por ${per(pool)} en la página)` : ""),
          });
        }
      } else if (d.kind === "hold") {
        Object.assign(data, { heldQty: d.heldQty, heldAt: d.heldAt, nextAttemptAt: new Date(new Date(d.heldAt).getTime() + ctx.opts.confirmMs) });
        if (pool.heldQty !== d.heldQty) {
          await log(tx, pool.id, "LECTURA", { readQty: snap.qty, result: "cambio grande en espera", detail: `Mercado Libre pasó de ${pool.agreed} a ${snap.qty} sin ventas que lo expliquen: se aplica si otra lectura lo confirma` });
        }
      } else if (d.kind === "wait") {
        data.nextAttemptAt = d.retryAt;
      } else if (d.kind === "review") {
        // lowered: cuánto se le bajó a la página por este pozo al frenarlo (el número más bajo posible). Al
        // resolver con "la página" se descuenta de las ventas de Mercado Libre que faltan copiar, para no
        // restarlas dos veces (mlPools.missedSalesFor; revisión del 30/11/2026).
        const review = {
          reason: d.reason, ml: snap.qty, web: web.unlimited ? null : current, wrote: pool.writeTarget ?? null,
          before: pool.writeBase?.qty ?? null, sold: snap.sold, at: now.toISOString(),
          lowered: web.unlimited ? 0 : Math.max(0, -(d.conservative || 0)), // en unidades de Mercado Libre (packs)
        };
        Object.assign(data, { status: "REVISAR", review, lastError: clip(d.reason) });
        await log(tx, pool.id, "REVISAR", { readQty: snap.qty, delta: d.conservative * per(pool), webBefore: web.qty, webAfter: web.unlimited ? null : current, detail: d.reason });
        reviews.push({ pool, review });
      }
      await tx.mlPool.update({ where: { id: pool.id }, data });
    }
    return { web: web.unlimited ? null : current, unlimited: web.unlimited, shortfall, reviews, sales, other };
  });

  if (outcome.broken) {
    reportError("mercadolibre", `Vínculo roto: ya no existe la ${unitLabel(unit)} vinculada a Mercado Libre`);
    return summary;
  }
  summary.applied = outcome.sales || outcome.other ? 1 : 0;
  summary.review = outcome.reviews.length;
  for (const r of outcome.reviews) {
    reportError("mercadolibre", `Pozo ${await poolText(r.pool)} en REVISAR: ${r.review.reason} (Mercado Libre ${r.review.ml}, página ${r.review.web})`);
  }
  if (outcome.shortfall > 0) {
    reportError("mercadolibre", `Sobreventa: se vendió en Mercado Libre más de lo que había en la página (${unitLabel(unit)}, faltan ${outcome.shortfall}). El stock quedó en 0.`);
  }
  if (outcome.unlimited) return summary;

  // 3. Escribir donde haga falta.
  for (const p of plans) {
    if (!["apply", "same", "baseline"].includes(p.d.kind)) { if (p.d.kind === "wait" || p.d.kind === "hold") summary.waiting++; continue; }
    const res = await writeIfNeeded(unit, p, account, tokenBox, ctx);
    if (res.stop) return { ...summary, stopped: res.stop };
    if (res.result === "written") summary.written++;
    if (res.result === "waiting") summary.waiting++;
  }
  return summary;
}

// Escribe el número de la página en el pozo, si hace falta y si está quieto.
// Devuelve { result: "written" | "waiting" | "skip" } o { stop: motivo } si hay que cortar la pasada.
async function writeIfNeeded(unit, plan, account, tokenBox, ctx) {
  const pool = await prisma.mlPool.findUnique({ where: { id: plan.pool.id } });
  if (!pool || !pool.active || pool.status !== "OK" || pool.writeTarget !== null) return { result: "skip" };
  const web = await webStock(unit);
  if (web.missing || web.unlimited || mlTarget(web.qty, pool, web.buffer) === plan.snap.qty) {
    if (pool.writeWantedAt) await prisma.mlPool.update({ where: { id: pool.id }, data: { writeWantedAt: null } });
    return { result: "skip" };
  }

  // Quieto hace settleMs. Si un producto se vende tan seguido que nunca se queda quieto, pasado
  // maxWaitMs alcanza con que la relectura de abajo coincida (sin ella, se pisaría una venta que la
  // página todavía no copió).
  const now = ctx.now();
  const wantedAt = pool.writeWantedAt ? new Date(pool.writeWantedAt) : now;
  const waitedTooLong = now - wantedAt >= ctx.opts.maxWaitMs;
  const quietSince = pool.lastChangeAt ? now - new Date(pool.lastChangeAt) : Infinity;
  if (quietSince < ctx.opts.settleMs && !waitedTooLong) {
    await prisma.mlPool.update({
      where: { id: pool.id },
      data: { writeWantedAt: wantedAt, nextAttemptAt: new Date(new Date(pool.lastChangeAt).getTime() + ctx.opts.settleMs) },
    });
    return { result: "waiting" };
  }

  // Releer justo antes de escribir: si cambió algo, se deja para la próxima pasada.
  const fresh = await readOne(pool, account, tokenBox, ctx);
  if (!fresh.ok) return (await readFailed(pool, fresh, ctx)) ? { stop: fresh.kind } : { result: "skip" };
  const snap = { qty: fresh.qty, sold: fresh.sold };
  if (!rules.sameRead(pool.lastRead, snap)) {
    await prisma.mlPool.update({
      where: { id: pool.id },
      data: {
        ...rules.afterRead(pool, snap, ctx.now()), dirty: true, writeWantedAt: wantedAt,
        nextAttemptAt: new Date(ctx.now().getTime() + (waitedTooLong ? 0 : ctx.opts.settleMs)),
      },
    });
    return { result: "waiting" };
  }

  // Variaciones del modelo viejo (11/12/2026): se escriben mandando todas las de la publicación y
  // controlando después que sigan todas (mlApi.putVariationQuantity). Si alguna vez se perdió una, quedan
  // todas frenadas hasta revisarlo (mlVariationGuard). Antes no se escribían nunca.
  if (fresh.target.variationId) {
    const stopped = await variationWritesStopped();
    if (stopped) {
      await prisma.mlPool.update({ where: { id: pool.id }, data: { lastError: clip(`Frenado: ${stopped.reason}`) } });
      return { result: "skip" };
    }
  }

  // El número de la página justo ahora (pudo cambiar desde la transacción).
  const latest = await webStock(unit);
  if (latest.missing || latest.unlimited || mlTarget(latest.qty, pool, latest.buffer) === snap.qty) return { result: "skip" };
  // packs: la página dividida por las unidades del pack; "se consigue del proveedor": + el colchón
  const W = mlTarget(latest.qty, pool, latest.buffer);

  // Anotar ANTES de llamar: si se corta en el medio, la próxima pasada cierra las cuentas igual (y se
  // reserva la revisión por si el proceso se reinicia justo acá).
  const startedAt = ctx.now();
  await prisma.mlPool.update({
    where: { id: pool.id },
    data: {
      writeTarget: W, writeBase: snap, writeStartedAt: startedAt, writeOutcome: "DESCONOCIDA", writeWantedAt: null,
      nextAttemptAt: new Date(startedAt.getTime() + ctx.opts.settleMs + LEASE_MS),
    },
  });
  const w = await adapter.writePool({ token: tokenBox.token, target: fresh.target, quantity: W, fetchImpl: ctx.fetchImpl });
  const after = ctx.now();
  const settleAt = new Date(after.getTime() + ctx.opts.settleMs + 1000);

  if (w.ok && w.lost?.length) {
    // Mercado Libre borró variaciones de la publicación: se frena todo lo que tiene variaciones y se avisa.
    // Este pozo cierra sus cuentas como siempre (su escritura se hizo); los colores perdidos quedan sin
    // publicación en su pozo y lo dicen solos en la próxima lectura.
    const reason = `Al escribir el stock de ${fresh.target.itemId} (variación ${fresh.target.variationId}) la publicación quedó sin ${w.lost.length === 1 ? "la variación" : "las variaciones"} ${w.lost.join(", ")}. Se frenaron todas las publicaciones con variaciones: revisala en Mercado Libre.`;
    await stopVariationWrites(reason, ctx.now());
    await prisma.mlPool.update({ where: { id: pool.id }, data: { writeOutcome: "APLICADA", agreed: W, nextAttemptAt: settleAt, lastError: clip(reason) } });
    await log(prisma, pool.id, "ESCRIBE", { readQty: snap.qty, writeQty: W, storedQty: w.stored, result: "variaciones perdidas", detail: reason });
    reportError("mercadolibre", reason);
    return { stop: "variations_lost" };
  }
  if (w.ok) {
    if (w.stored === null || w.stored === W) {
      await prisma.mlPool.update({ where: { id: pool.id }, data: { writeOutcome: "APLICADA", agreed: W, nextAttemptAt: settleAt } });
      await log(prisma, pool.id, "ESCRIBE", { readQty: snap.qty, writeQty: W, storedQty: w.stored, result: "ok", detail: `Mercado Libre: ${snap.qty} → ${W}` });
      return { result: "written" };
    }
    // La respuesta trae otro número. Puede ser un tope de la publicación o una respuesta todavía vieja:
    // no se sabe, así que queda como escritura sin confirmar y lo decide la lectura de después (si
    // Mercado Libre de verdad guardó otro número, las cuentas no cierran y el pozo queda para revisar).
    await prisma.mlPool.update({ where: { id: pool.id }, data: { nextAttemptAt: settleAt } });
    await log(prisma, pool.id, "ESCRIBE", {
      readQty: snap.qty, writeQty: W, storedQty: w.stored, result: "respuesta distinta",
      detail: `Se mandó ${W} y la respuesta dice ${w.stored}: se confirma con la próxima lectura`,
    });
    return { result: "written" };
  }

  if (w.kind === "transient" || w.kind === "bad_response") {
    // Resultado desconocido: queda anotado y se cierra con la próxima lectura quieta.
    const attempts = (pool.attempts || 0) + 1;
    await prisma.mlPool.update({ where: { id: pool.id }, data: { attempts, lastError: clip(w.message), nextAttemptAt: settleAt } });
    await log(prisma, pool.id, "ESCRIBE", { readQty: snap.qty, writeQty: W, result: "sin respuesta", detail: w.message });
    // Con colores adentro no se pudo controlar que sigan todos: se avisa para mirarlo en Mercado Libre.
    if (fresh.target.variationId) reportError("mercadolibre", `${w.message} (publicación ${fresh.target.itemId}, variación ${fresh.target.variationId}): revisá en Mercado Libre que tenga todos sus colores`);
    return { result: "written" };
  }

  // Mercado Libre dijo que no: no se escribió nada.
  const clear = { writeTarget: null, writeBase: DbNull, writeStartedAt: null, writeOutcome: null };
  if (w.kind === "rate_limit") {
    await prisma.mlPool.update({ where: { id: pool.id }, data: { ...clear, dirty: true } });
    await brake(ctx, w.retryAfterMs);
    return { stop: "rate_limit" };
  }
  if (w.kind === "auth") {
    await prisma.mlPool.update({ where: { id: pool.id }, data: { ...clear, dirty: true } });
    await noteAccountError(w.message, ctx);
    return { stop: "auth" };
  }
  await prisma.mlPool.update({ where: { id: pool.id }, data: { ...clear, status: "ERROR", lastError: clip(`Mercado Libre no aceptó el cambio: ${w.message}`), nextAttemptAt: null } });
  await log(prisma, pool.id, "ESCRIBE", { readQty: snap.qty, writeQty: W, result: "rechazado", detail: w.message });
  reportError("mercadolibre", `Pozo ${await poolText(pool)}: Mercado Libre no aceptó el stock ${W}: ${w.message}`);
  return { result: "skip" };
}

module.exports = { syncUnit, withLock, webStock, readOne, brake, makeCtx, backoffMs, ACTOR, FROZEN, per, mlTarget };
