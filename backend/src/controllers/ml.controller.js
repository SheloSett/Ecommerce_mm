// Mercado Libre en el panel: conexión de la cuenta, modo, publicaciones y vínculos. Ver services/ml/.
// Ninguna respuesta trae tokens ni claves.
const crypto = require("crypto");

const prisma = require("../lib/prisma");
const { actorOf } = require("../services/stock.service");
const { mlConfig, missingForConnect } = require("../services/ml/mlConfig");
const mlAuth = require("../services/ml/mlAuth");
const mlPools = require("../services/ml/mlPools");
const { refreshListings, isRefreshing, attachItem } = require("../services/ml/mlListings");
const mlWorker = require("../services/ml/mlWorker");
// Cambiar el modo y desconectar esperan a que termine la unidad que se está sincronizando (revisión del
// 30/11/2026): sin el candado, una escritura a Mercado Libre podía salir segundos DESPUÉS de pasar a
// Observar o Apagado. Ver también el control del modo en mlSync.writeIfNeeded.
const { withLock } = require("../services/ml/mlSync");
const mlMissing = require("../services/ml/mlMissing");
const mlToWeb = require("../services/ml/mlToWeb"); // En Mercado Libre y no en la página (01/12/2026)
const mlRelist = require("../services/ml/mlRelist"); // Publicar de nuevo una cerrada (11/12/2026)
const mlMatchAi = require("../services/ml/mlMatchAi");
const mlPublish = require("../services/ml/mlPublish");
const mlSales = require("../services/ml/mlSales");
const mlBulkActivate = require("../services/ml/mlBulkActivate"); // activar las que coinciden (09/12/2026)
const mlBulkLink = require("../services/ml/mlBulkLink"); // vincular por SKU de una vez (07/12/2026) // ventas de Mercado Libre en el panel (07/12/2026)

const MODES = new Set(["APAGADO", "OBSERVAR", "ACTIVO"]);

function send(res, r) {
  if (r && r.ok === false) return res.status(r.status || 400).json({ error: r.error, ...(Array.isArray(r.problems) ? { problems: r.problems } : {}) });
  return res.json(r);
}

// ─── Cuenta ─────────────────────────────────────────────────────────────────

async function getStatus(req, res) {
  try {
    const cfg = mlConfig();
    const account = await prisma.mlAccount.findUnique({ where: { id: mlAuth.ACCOUNT_ID } });
    const pools = await prisma.mlPool.findMany({ where: { productId: { not: null } } });
    const count = (pred) => pools.filter(pred).length;
    res.json({
      enabled:        cfg.enabled,
      tokenSource:    cfg.tokenSource,
      missing:        missingForConnect(cfg),
      webhookReady:   cfg.webhookToken.length >= 24,
      status:         account?.status || "DESCONECTADA",
      mode:           account?.mode || "APAGADO",
      nickname:       account?.nickname || null,
      connectedAt:    account?.connectedAt || null,
      connectedBy:    account?.connectedBy || null,
      pausedUntil:    account?.pausedUntil || null,
      lastWebhookAt:  account?.lastWebhookAt || null,
      lastPassAt:     account?.lastPassAt || null,
      lastRefreshAt:  account?.lastRefreshAt || null,
      lastError:      account?.lastError || null,
      lastErrorAt:    account?.lastErrorAt || null,
      listingsAt:     account?.listingsAt || null,
      listingsResult: account?.listingsResult || null,
      refreshing:     isRefreshing(),
      pools: {
        linked:  pools.length,
        active:  count((p) => p.active),
        review:  count((p) => p.status === "REVISAR"),
        errors:  count((p) => ["ERROR", "ROTO", "CERRADO"].includes(p.status)),
      },
    });
  } catch (err) {
    console.error("ml getStatus:", err);
    res.status(500).json({ error: "No se pudo leer el estado de Mercado Libre" });
  }
}

async function startOAuth(req, res) {
  try {
    send(res, await mlAuth.startOAuth({ user: req.user }));
  } catch (err) {
    console.error("ml startOAuth:", err.message);
    res.status(500).json({ error: "No se pudo empezar la conexión" });
  }
}

async function exchangeOAuth(req, res) {
  try {
    const { code, state } = req.body || {};
    send(res, await mlAuth.exchangeOAuth({ user: req.user, code, state, actor: actorOf(req.user) }));
  } catch (err) {
    console.error("ml exchangeOAuth:", err.message);
    res.status(500).json({ error: "No se pudo completar la conexión" });
  }
}

// Con ML_TOKEN_SOURCE=publicador: comprobar el acceso que presta el publicador y dejar la cuenta conectada.
async function connectPublicador(req, res) {
  try {
    if (mlConfig().tokenSource !== "publicador") return res.status(400).json({ error: "Este servidor usa su propia conexión con Mercado Libre" });
    send(res, await mlAuth.connectViaPublicador({ actor: actorOf(req.user) }));
  } catch (err) {
    console.error("ml connectPublicador:", err.message);
    res.status(500).json({ error: "No se pudo completar la conexión" });
  }
}

async function disconnect(req, res) {
  try {
    // Antes: send(res, await mlAuth.disconnect());
    send(res, await withLock(() => mlAuth.disconnect()));
  } catch (err) {
    console.error("ml disconnect:", err.message);
    res.status(500).json({ error: "No se pudo desconectar" });
  }
}

async function updateSettings(req, res) {
  try {
    const mode = String(req.body?.mode || "");
    if (!MODES.has(mode)) return res.status(400).json({ error: "Modo inválido" });
    await mlAuth.ensureAccount();
    // Antes: el update directo, sin esperar a la unidad en curso
    await withLock(() => prisma.mlAccount.update({ where: { id: mlAuth.ACCOUNT_ID }, data: { mode } }));
    if (mode !== "APAGADO") mlWorker.kick();
    res.json({ ok: true, mode });
  } catch (err) {
    console.error("ml updateSettings:", err.message);
    res.status(500).json({ error: "No se pudo guardar" });
  }
}

// ─── Publicaciones y vínculos ───────────────────────────────────────────────

async function refresh(req, res) {
  const running = isRefreshing();
  const job = refreshListings();
  // No se espera: con muchas publicaciones tarda más que el tiempo de espera del panel.
  job.catch(() => {});
  res.status(202).json({ ok: true, started: !running });
}

function wrap(fn) {
  return async (req, res) => {
    try {
      send(res, await fn(req));
    } catch (err) {
      console.error("ml:", err);
      res.status(500).json({ error: "Error inesperado" });
    }
  };
}

const listPools    = wrap(async () => ({ ok: true, pools: await mlPools.listPools() }));
const searchUnits  = wrap(async (req) => ({ ok: true, units: await mlPools.searchUnits(req.query.q) }));
const linkPool     = wrap((req) => mlPools.linkPool(req.params.id, req.body || {}, actorOf(req.user)));
const unlinkPool   = wrap((req) => mlPools.unlinkPool(req.params.id));
const activatePool = wrap((req) => mlPools.activatePool(req.params.id, req.body || {}, actorOf(req.user)));
const resolvePool  = wrap((req) => mlPools.resolvePool(req.params.id, req.body || {}, actorOf(req.user)));
const deactivate   = wrap((req) => mlPools.deactivatePool(req.params.id));
const checkPool    = wrap((req) => mlPools.checkPool(req.params.id));
const poolCycles   = wrap((req) => mlPools.poolCycles(req.params.id));
const peekPool     = wrap((req) => mlPools.peekPool(req.params.id));

// ─── En la página y no en Mercado Libre ─────────────────────────────────────

const listMissing  = wrap(async () => ({ ok: true, ...(await mlMissing.listMissing()), ai: mlMatchAi.aiStatus() }));
const skipProduct  = wrap((req) => mlMissing.setSkip(req.params.productId, req.body?.skip === true, actorOf(req.user)));
const dismissMatch = wrap((req) => mlMissing.dismiss(req.params.productId, req.body?.poolId));
// Un solo producto: "Publicar en Mercado Libre" desde la ficha nueva o el listado (01/12/2026)
const missingOne   = wrap((req) => mlMissing.missingOne(req.params.productId));
// En Mercado Libre y no en la página: el borrador del producto para la web (01/12/2026)
const webDraft     = wrap((req) => mlToWeb.webDraft(req.params.id));
// Una foto de Mercado Libre para el panel (el navegador no la puede bajar: mlstatic.com no manda CORS)
async function mlImage(req, res) {
  try {
    const r = await mlToWeb.mlImage(req.query.url);
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    res.set("Content-Type", r.contentType);
    res.set("Cache-Control", "private, max-age=300");
    res.set("X-Content-Type-Options", "nosniff");
    return res.send(r.buffer);
  } catch (err) {
    console.error("ml image:", err.message);
    return res.status(500).json({ error: "No se pudo bajar la foto" });
  }
}

// La búsqueda con IA corre en segundo plano (puede tardar minutos): el panel mira el avance en /missing.
function startAiSearch(req, res) {
  const r = mlMatchAi.startAiSearch({ actor: actorOf(req.user), force: req.body?.force === true });
  if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
  return res.status(202).json({ ok: true, started: r.started });
}

// ─── Publicar en Mercado Libre ──────────────────────────────────────────────

const publishDraft  = wrap((req) => mlPublish.draft(req.params.productId, { categoryId: req.body?.category ?? null }));
const publishFees   = wrap((req) => mlPublish.fees(req.query.price, req.query.category));
const publishCats   = wrap((req) => mlPublish.categoriesFor(req.query.q));
const publishItem   = wrap((req) => mlPublish.publish(req.params.productId, req.body || {}, actorOf(req.user)));
const relistDraft   = wrap((req) => mlRelist.relistDraft(req.params.id));
const relistItem    = wrap((req) => mlRelist.relist(req.params.id, req.body || {}, actorOf(req.user)));

// ─── Avisos de Mercado Libre (público) ──────────────────────────────────────
// Mercado Libre no firma sus avisos: la dirección lleva una clave (ML_WEBHOOK_TOKEN). Sin la clave
// correcta responde 404 sin tocar la base. Con la clave, responde 200 enseguida (Mercado Libre pide
// menos de 500 ms) y recién después marca qué hay que releer. Nunca se confía en el contenido del aviso:
// solo dice QUÉ mirar; el número se le vuelve a pedir a la API.

function tokenMatches(given, expected) {
  if (typeof given !== "string" || !expected || expected.length < 24) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const STOCK_TOPICS = new Set(["stock-location", "stock-locations", "stock_locations"]);
// Preguntas, mensajes y reclamos (09/12/2026): solo adelantan la próxima mirada (services/ml/mlInbox.js).
const INBOX_TOPICS = new Set(["questions", "messages", "claims", "claims_actions", "post_purchase"]);
let lastWebhookNoted = 0;

async function handleNotification(body, { cfg = mlConfig(), now = new Date(), ctx = undefined } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ignored: "formato" };
  const topic = typeof body.topic === "string" ? body.topic : "";
  const resource = typeof body.resource === "string" ? body.resource : "";
  if (String(body.user_id ?? "") !== cfg.expectedUserId) return { ignored: "usuario" };

  let where = null;
  let m;
  if (topic === "items" && (m = resource.match(/^\/items\/(MLA\d{6,15})$/))) {
    const listings = await prisma.mlListing.findMany({ where: { itemId: m[1] } });
    let ids = [...new Set(listings.map((l) => l.poolId).filter(Boolean))];
    // Publicación nueva (todavía no traída): se pide y se suma a su pozo. Si el pozo ya estaba
    // vinculado, sus ventas se cuentan desde ahora.
    if (!listings.length) ids = await attachItem(m[1], ctx);
    if (ids.length) where = { id: { in: ids } };
  } else if (STOCK_TOPICS.has(topic) && (m = resource.match(/^\/user-products\/(MLAU\d{3,20})\/stock$/))) {
    where = { userProductId: m[1] };
  } else if (INBOX_TOPICS.has(topic)) {
    require("../services/ml/mlInbox").noteChange();
  } else if (topic !== "orders_v2") {
    return { ignored: "tópico" };
  } else {
    mlSales.noteOrder(); // hubo una venta o cambió: traerlas en la próxima vuelta (menos de un minuto)
  }

  if (now.getTime() - lastWebhookNoted > 60 * 1000) {
    lastWebhookNoted = now.getTime();
    await prisma.mlAccount.updateMany({ where: { id: mlAuth.ACCOUNT_ID }, data: { lastWebhookAt: now } });
  }
  if (!where) return { marked: 0 };
  const r = await prisma.mlPool.updateMany({ where: { ...where, productId: { not: null } }, data: { dirty: true } });
  if (r.count) mlWorker.kick();
  return { marked: r.count };
}

// Va antes de leer el cuerpo: sin la clave correcta no se lee nada ni se toca la base.
function webhookGate(req, res, next) {
  const cfg = mlConfig();
  if (!cfg.enabled || !tokenMatches(req.params.token, cfg.webhookToken)) {
    return res.status(404).json({ error: "Ruta no encontrada" });
  }
  next();
}

function webhook(req, res) {
  const cfg = mlConfig();
  if (!cfg.enabled || !tokenMatches(req.params.token, cfg.webhookToken)) {
    return res.status(404).json({ error: "Ruta no encontrada" });
  }
  res.status(200).json({ ok: true });
  return handleNotification(req.body, { cfg }).catch((err) => console.error("[mercadolibre] aviso:", err.message));
}

// ─── Vincular por SKU de una vez (permiso Productos) ────────────────────────
async function linkBySkuPlan(req, res) {
  try {
    res.json(await mlBulkLink.plan());
  } catch (err) {
    console.error("[mercadolibre] vincular por SKU:", err);
    res.status(500).json({ error: "No se pudo comparar los SKU" });
  }
}
async function linkBySkuApply(req, res) {
  try {
    const r = await mlBulkLink.apply(req.body?.poolIds, actorOf(req.user));
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    res.json(r);
  } catch (err) {
    console.error("[mercadolibre] vincular por SKU:", err);
    res.status(500).json({ error: "No se pudo vincular" });
  }
}

async function linkByTitlePlan(req, res) {
  try {
    res.json(await mlBulkLink.planByTitle({ state: req.query.state === "all" ? "all" : "active" }));
  } catch (err) {
    console.error("[mercadolibre] vincular por nombre:", err);
    res.status(500).json({ error: "No se pudo comparar los nombres" });
  }
}
async function linkByTitleApply(req, res) {
  try {
    const r = await mlBulkLink.applyPairs(req.body?.pairs, actorOf(req.user));
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    res.json(r);
  } catch (err) {
    console.error("[mercadolibre] vincular por nombre:", err);
    res.status(500).json({ error: "No se pudo vincular" });
  }
}

// ─── Activar de una vez las que coinciden (permiso Productos) ────────────────
const activateMatchingPlan  = wrap(() => mlBulkActivate.plan());
const activateMatchingApply = wrap((req) => mlBulkActivate.apply(req.body?.items ?? req.body?.poolIds, actorOf(req.user)));

// ─── Ventas de Mercado Libre (permiso Órdenes) ──────────────────────────────
async function listSales(req, res) {
  try {
    const q = req.query;
    // uncounted=1 (14/12/2026): las que no suman en el Dashboard, de los días dateFrom–dateTo en hora argentina,
    // igual que salesSummary (desde el link del Dashboard)
    if (q.uncounted === "1") {
      const { isDay, arDayStart, arDayEnd } = require("../utils/arDates");
      return res.json(await mlSales.list({
        uncounted: true, from: isDay(q.dateFrom) ? arDayStart(q.dateFrom) : null, to: isDay(q.dateTo) ? arDayEnd(q.dateTo) : null,
        search: q.search, limit: q.limit, page: q.page, sort: q.sort,
      }));
    }
    res.json(await mlSales.list({ from: q.from, to: q.to, search: q.search, limit: q.limit, page: q.page, status: q.status, sort: q.sort }));
  } catch (err) {
    console.error("[mercadolibre] ventas:", err);
    res.status(500).json({ error: "No se pudieron leer las ventas de Mercado Libre" });
  }
}
async function getSale(req, res) {
  try {
    const sale = await mlSales.get(req.params.orderId, { refresh: true });
    if (!sale) return res.status(404).json({ error: "No existe esa venta" });
    res.json({ sale });
  } catch (err) {
    console.error("[mercadolibre] venta:", err);
    res.status(500).json({ error: "No se pudo leer la venta" });
  }
}
// Para el Dashboard: lo de Mercado Libre de un período (días en hora argentina, como las estadísticas).
async function salesSummary(req, res) {
  try {
    const { isDay, arDayStart, arDayEnd } = require("../utils/arDates");
    const { dateFrom, dateTo } = req.query;
    res.json(await mlSales.summary({ from: isDay(dateFrom) ? arDayStart(dateFrom) : null, to: isDay(dateTo) ? arDayEnd(dateTo) : null }));
  } catch (err) {
    console.error("[mercadolibre] resumen de ventas:", err);
    res.status(500).json({ error: "No se pudo calcular lo de Mercado Libre" });
  }
}
// Flex: elegir a mano la zona de la moto de una venta (14/12/2026). zoneId: el de Configuración → Envíos, o "none".
async function saleDelivery(req, res) {
  try {
    const r = await require("../services/ml/mlFlexDelivery").setDelivery(req.params.orderId, String(req.body?.zoneId ?? ""), actorOf(req.user));
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    res.json(r);
  } catch (err) {
    console.error("[mercadolibre] gasto del envío Flex:", err);
    res.status(500).json({ error: "No se pudo guardar la zona" });
  }
}
// Surtidos: qué variantes salieron en una venta (descuenta el stock) y deshacerlo.
async function saleAssorted(req, res) {
  try {
    const r = await mlSales.deductAssorted(req.params.orderId, req.body?.index, req.body?.picks, actorOf(req.user));
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    res.json(r);
  } catch (err) {
    console.error("[mercadolibre] surtido:", err);
    res.status(500).json({ error: "No se pudo descontar el stock" });
  }
}
async function saleAssortedUndo(req, res) {
  try {
    const r = await mlSales.undoAssorted(req.params.orderId, req.params.index, actorOf(req.user));
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    res.json(r);
  } catch (err) {
    console.error("[mercadolibre] deshacer surtido:", err);
    res.status(500).json({ error: "No se pudo deshacer" });
  }
}
// Devoluciones (14/12/2026): «¿Llegó bien?» de una venta devuelta. body.lines: [{ index, ok }] o, en un surtido,
// [{ index, variants: [{ variantId, ok }] }]. Suma al stock lo que llegó bien (si la web había descontado la venta).
async function saleReturnCheck(req, res) {
  try {
    const r = await require("../services/ml/mlReturns").checkReturn(req.params.orderId, req.body, actorOf(req.user));
    if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
    res.json(r);
  } catch (err) {
    console.error("[mercadolibre] devolución:", err);
    res.status(500).json({ error: "No se pudo guardar la revisión de la devolución" });
  }
}
async function refreshSales(req, res) {
  const days =Math.min(90, Math.max(0, parseInt(req.body?.days, 10) || 0)) || null;
  // Si justo las está trayendo sola (cada 10 minutos, o completando envíos), no es un error.
  if (mlSales.status().running) return res.json({ ok: true, running: true });
  const r = await mlSales.sync({}, { days });
  if (!r.ok) return res.status(409).json({ error: r.error });
  res.json(r);
}
// Manda las etiquetas: el .zip (para la térmica, con el PDF adentro) como descarga, el PDF para ver.
function sendLabels(res, r, base) {
  if (!r.ok) return res.status(r.status || 502).json({ error: r.error });
  const zip = r.format === "zip";
  res.setHeader("Content-Type", zip ? "application/zip" : "application/pdf");
  res.setHeader("Content-Disposition", `${zip ? "attachment" : "inline"}; filename="${base}.${zip ? "zip" : "pdf"}"`);
  res.setHeader("X-Etiquetas", String(r.count || 1)); // cuántas etiquetas (envíos) trae
  res.setHeader("Access-Control-Expose-Headers", "X-Etiquetas");
  res.setHeader("Cache-Control", "no-store");
  res.send(r.buffer);
}
// GET /api/ml/sales/:orderId/label?format=zip|pdf — la de una venta (09/12/2026: también el .zip).
// Antes: siempre el PDF, y el nombre del archivo usaba /D/g en vez de /\D/g.
async function saleLabel(req, res) {
  try {
    const format = req.query.format === "zip" ? "zip" : "pdf";
    const r = await mlSales.labels([req.params.orderId], { format });
    sendLabels(res, r, `etiqueta-ml-${String(req.params.orderId).replace(/\D/g, "")}`);
  } catch (err) {
    console.error("[mercadolibre] etiqueta:", err);
    res.status(500).json({ error: "No se pudo traer la etiqueta" });
  }
}
// POST /api/ml/sales/labels { orderIds: [...], format: "zip" | "pdf" } — varias ventas juntas, con la hoja de
// control completa (09/12/2026).
async function saleLabels(req, res) {
  try {
    const orderIds = Array.isArray(req.body?.orderIds) ? req.body.orderIds : [];
    const format = req.body?.format === "pdf" ? "pdf" : "zip";
    const r = await mlSales.labels(orderIds, { format });
    const day = new Date().toISOString().slice(0, 10);
    sendLabels(res, r, `etiquetas-ml-${day}`);
  } catch (err) {
    console.error("[mercadolibre] etiquetas:", err);
    res.status(500).json({ error: "No se pudieron traer las etiquetas" });
  }
}

module.exports = {
  linkBySkuPlan, linkBySkuApply, linkByTitlePlan, linkByTitleApply, activateMatchingPlan, activateMatchingApply,
  saleAssorted, saleAssortedUndo, saleReturnCheck,
  listSales, getSale, refreshSales, saleLabel, saleLabels, salesSummary, saleDelivery,
  getStatus, startOAuth, exchangeOAuth, connectPublicador, disconnect, updateSettings,
  refresh, listPools, searchUnits, linkPool, unlinkPool, activatePool, resolvePool, deactivate, checkPool, poolCycles, peekPool,
  listMissing, missingOne, webDraft, mlImage, skipProduct, dismissMatch, startAiSearch,
  publishDraft, publishFees, publishCats, publishItem, relistDraft, relistItem,
  webhook, webhookGate, handleNotification, tokenMatches,
};
