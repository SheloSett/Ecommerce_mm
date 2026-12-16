// Tests del motor de sincronización de stock con Mercado Libre (services/ml/mlSync.js y mlWorker.js),
// contra un Mercado Libre simulado (helpers/fakeMl.js) y una base simulada (helpers/fakeMlDb.js).
// Correr con: npm test
//
// Cada caso termina comparando tres números: el stock de la página, el de Mercado Libre y lo que
// "de verdad" queda (lo que había menos todas las ventas de los dos lados).
const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");

process.env.SECRETS_KEY = crypto.randomBytes(32).toString("base64");

const root = path.join(__dirname, "..");
const stub = (resolved, exportsObj) => { require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj }; };
const { makeFakePrisma } = require("./helpers/fakeMlDb");
const { FakeMl } = require("./helpers/fakeMl");

let db;
let clock;
const fake = makeFakePrisma(() => db, () => clock.now());
stub(require.resolve("@prisma/client", { paths: [root] }), { PrismaClient: function FakePrismaClient() { return fake; } });
const alerts = [];
stub(require.resolve("../src/services/errorAlerts.service"), { reportError: (kind, message) => alerts.push({ kind, message }) });

const { seal } = require("../src/utils/secretBox");
const stock = require("../src/services/stock.service");
const mlSync = require("../src/services/ml/mlSync");
const mlWorker = require("../src/services/ml/mlWorker");
const mlPools = require("../src/services/ml/mlPools");
const { DEFAULTS } = require("../src/services/ml/mlRules");

const T0 = Date.parse("2026-11-20T15:00:00Z");
const ITEM = "MLA1000001";
const UP = "MLAU100";
const UNIT = { productId: 1, variantId: null };
const cfg = {
  enabled: true, appId: "1234567890", clientSecret: "secreto-app", redirectUri: "https://tienda.example/admin/mercadolibre/conectar",
  webhookToken: "w".repeat(32), expectedUserId: "123456789", pkce: true,
};

let ml;
function ctx() {
  return { now: () => clock.now(), fetchImpl: ml.fetch, cfg, sleep: null, opts: DEFAULTS };
}

async function setup({ web = 10, mlQty = 10, sold = 5, mode = "ACTIVO", items = [ITEM], active = true, unlimited = false, depotBuffer = null } = {}) {
  clock = { t: T0, now() { return new Date(this.t); }, advance(secs) { this.t += secs * 1000; } };
  db = { mlAccount: [], mlPool: [], mlListing: [], mlCycle: [], product: [], productVariant: [], movements: [], siteConfig: [] };
  alerts.length = 0;
  ml = new FakeMl();
  ml.addUp(UP, mlQty);
  for (const id of items) ml.addItem(id, { up: UP, sold });
  const { access, refresh } = ml.issueTokens();
  await fake.mlAccount.create({
    data: {
      id: 1, mlUserId: cfg.expectedUserId, nickname: "TIENDA", status: "CONECTADA", mode,
      accessToken: seal("ml.access_token", access), refreshToken: seal("ml.refresh_token", refresh),
      tokenExpiresAt: new Date(T0 + 5 * 3600 * 1000),
    },
  });
  await fake.product.create({ data: { id: 1, name: "Parlante", stock: web, stockUnlimited: unlimited, depotBuffer } });
  const soldMap = Object.fromEntries(items.map((i) => [i, sold]));
  const long = new Date(T0 - 10 * 60 * 1000);
  await fake.mlPool.create({
    data: {
      id: 1, key: `UP:${UP}`, userProductId: UP, productId: 1, variantId: null, active, status: "OK",
      agreed: mlQty, agreedSold: soldMap, lastRead: { qty: mlQty, sold: soldMap }, lastReadAt: long, lastChangeAt: long,
    },
  });
  for (const id of items) {
    await fake.mlListing.create({ data: { itemId: id, variationId: "", poolId: 1, userProductId: UP, title: `Parlante ${id}`, status: "active" } });
  }
}

const webQty = () => db.product[0].stock;
const pool = (id = 1) => db.mlPool.find((p) => p.id === id);
const reasons = () => db.movements.map((m) => `${m.reason}:${m.delta}`);
const sync = () => mlSync.syncUnit(UNIT, ctx());
const webSale = (n = 1) => stock.adjustStock({ productId: 1, delta: -n, reason: stock.REASONS.VENTA });

// Pasadas espaciadas (como el tick del trabajador) hasta que no quede nada pendiente.
async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    clock.advance(25);
    await sync();
  }
}

describe("los cuatro casos del plan", () => {
  beforeEach(() => setup());

  test("venta en Mercado Libre: la página baja y no se escribe nada", async () => {
    ml.sell(ITEM, 1);
    await sync();
    assert.equal(webQty(), 9);
    assert.equal(ml.qty(UP), 9);
    assert.deepEqual(reasons(), ["VENTA_ML:-1"]);
    assert.equal(ml.puts.length, 0);
  });

  test("venta en la página: se escribe en Mercado Libre y se cierran las cuentas", async () => {
    await webSale(1);
    await sync();
    assert.equal(ml.qty(UP), 9);
    assert.equal(pool().writeTarget, 9);
    await settle();
    assert.equal(webQty(), 9);
    assert.equal(ml.qty(UP), 9);
    assert.equal(pool().writeTarget, null, "la escritura quedó cerrada");
    assert.equal(ml.puts.length, 1);
  });

  test("carga a mano en Mercado Libre: la página copia el número", async () => {
    ml.setQty(UP, 15);
    await sync();
    assert.equal(webQty(), 15);
    assert.deepEqual(reasons(), ["CAMBIO_ML:5"]);
    assert.equal(ml.puts.length, 0);
  });

  test("una venta en cada lado a la vez: los dos en 8", async () => {
    ml.sell(ITEM, 1);
    await webSale(1);
    await sync();
    assert.equal(webQty(), 8);
    assert.equal(ml.puts.length, 0, "Mercado Libre acaba de cambiar: espera a que se quede quieto");
    await settle();
    assert.equal(webQty(), 8);
    assert.equal(ml.qty(UP), 8);
  });
});

describe("escribir pisa: ventas en el momento justo", () => {
  beforeEach(() => setup());

  test("una venta que entra justo antes de la escritura (queda pisada) se recupera", async () => {
    await webSale(1);                     // página 9
    ml.onPut(() => ml.sell(ITEM, 1));     // Mercado Libre vende 1 (10 → 9) y la escritura de 9 lo pisa
    await sync();
    assert.equal(ml.qty(UP), 9, "Mercado Libre perdió su venta");
    await settle();
    assert.equal(webQty(), 8, "la página descontó la venta pisada");
    assert.equal(ml.qty(UP), 8, "y se la volvió a escribir a Mercado Libre");
    assert.deepEqual(reasons(), ["VENTA:-1", "VENTA_ML:-1"]);
  });

  test("una venta que entra justo después de la escritura no se cuenta dos veces", async () => {
    await webSale(1);
    ml.afterPut(() => ml.sell(ITEM, 1));
    await sync();
    await settle();
    assert.equal(webQty(), 8);
    assert.equal(ml.qty(UP), 8);
    assert.equal(ml.puts.length, 1, "no hizo falta volver a escribir");
  });

  test("escritura sin respuesta que entró", async () => {
    await webSale(1);
    ml.failNextPut("timeout-after");
    await sync();
    assert.equal(pool().writeOutcome, "DESCONOCIDA");
    await settle();
    assert.equal(webQty(), 9);
    assert.equal(ml.qty(UP), 9);
    assert.equal(ml.puts.length, 1);
    assert.equal(pool().writeTarget, null);
  });

  test("escritura sin respuesta que no entró: se vuelve a escribir", async () => {
    await webSale(1);
    ml.failNextPut("timeout-before");
    await sync();
    await settle();
    assert.equal(webQty(), 9);
    assert.equal(ml.qty(UP), 9);
    assert.equal(ml.puts.length, 1, "la que entró es la segunda");
  });

  test("escritura sin respuesta, que no entró, y una venta en el medio", async () => {
    await webSale(1);
    ml.failNextPut("timeout-before");
    await sync();
    ml.sell(ITEM, 1);
    await settle();
    assert.equal(webQty(), 8);
    assert.equal(ml.qty(UP), 8);
  });

  test("lectura vieja apenas después de escribir: se espera, no se escribe dos veces", async () => {
    await webSale(1);
    ml.onPut(() => ml.staleReads(ITEM, 2));
    await sync();
    await settle(8);
    assert.equal(webQty(), 9);
    assert.equal(ml.qty(UP), 9);
    assert.equal(ml.puts.length, 1);
    assert.equal(pool().status, "OK");
  });

  test("un 500 al escribir no frena: queda desconocida y se cierra después", async () => {
    await webSale(2);
    ml.failNextPut(500);
    await sync();
    await settle();
    assert.equal(webQty(), 8);
    assert.equal(ml.qty(UP), 8);
  });
});

describe("protecciones", () => {
  test("sobreventa: los dos vendieron la última unidad", async () => {
    await setup({ web: 1, mlQty: 1 });
    ml.sell(ITEM, 1);
    await webSale(1);
    await sync();
    assert.equal(webQty(), 0);
    assert.equal(ml.qty(UP), 0);
    assert.ok(alerts.some((a) => /Sobreventa/.test(a.message)));
  });

  test("429 al leer: se frena toda la cuenta y la próxima pasada no hace nada", async () => {
    await setup();
    ml.failReads(429);
    const r = await sync();
    assert.equal(r.stopped, "rate_limit");
    const account = db.mlAccount[0];
    assert.ok(account.pausedUntil > clock.now());
    assert.equal(account.pauseLevel, 1);
    ml.sell(ITEM, 1);
    assert.equal((await mlWorker.runPass(ctx())).skipped, "frenada");
    assert.equal(webQty(), 10);
  });

  test("429 al escribir: no se escribió nada y se frena la cuenta", async () => {
    await setup();
    await webSale(1);
    ml.failNextPut(429);
    await sync();
    assert.equal(ml.qty(UP), 10);
    assert.equal(pool().writeTarget, null, "un 429 es un no: no queda escritura pendiente");
    assert.ok(db.mlAccount[0].pausedUntil > clock.now());
  });

  test("corte al leer: reintento con espera, sin tocar nada", async () => {
    await setup();
    ml.failReads("timeout");
    await sync();
    assert.equal(pool().attempts, 1);
    assert.ok(pool().nextAttemptAt > clock.now());
    assert.equal(webQty(), 10);
  });

  // 16/12/2026: el mail decía solo «UP:MLAU…» y el dueño no sabía qué publicación era
  test("publicación en revisión: reintenta y, a la 6.ª, el mail dice cuál es y qué hacer", async () => {
    await setup();
    ml.items.get(ITEM).status = "under_review";
    for (let i = 0; i < 6; i++) { clock.advance(31 * 60); await sync(); }
    assert.equal(pool().attempts, 6);
    assert.equal(webQty(), 10, "no se toca nada");
    const mail = alerts.filter((a) => /No se puede leer el pozo/.test(a.message));
    assert.equal(mail.length, 1, "un solo mail");
    assert.match(mail[0].message, /UP:MLAU100 \(MLA1000001 «Parlante MLA1000001»\) hace rato: La publicación está en revisión en Mercado Libre\. Entrá a la publicación/);
  });

  test("vínculo roto: el producto ya no existe y nunca se manda un 0", async () => {
    await setup();
    db.product = [];
    ml.sell(ITEM, 1);
    await sync();
    assert.equal(pool().status, "ROTO");
    assert.equal(ml.puts.length, 0);
    assert.ok(alerts.some((a) => /Vínculo roto/.test(a.message)));
  });

  test("producto con stock ilimitado: no se sincroniza", async () => {
    await setup({ unlimited: true });
    ml.sell(ITEM, 1);
    await sync();
    assert.equal(webQty(), 10);
    assert.equal(ml.puts.length, 0);
    assert.match(pool().lastError, /ilimitado/);
  });

  test("una publicación que pasa a otro producto de Mercado Libre frena el pozo", async () => {
    await setup();
    ml.items.get(ITEM).user_product_id = "MLAU999";
    ml.addUp("MLAU999", 3);
    await sync();
    assert.equal(pool().status, "REVISAR");
    assert.equal(webQty(), 10);
    assert.equal(ml.puts.length, 0);
  });

  test("Mercado Libre guarda otro número que el enviado: se confirma leyendo y queda para revisar", async () => {
    await setup();
    await webSale(1);
    ml.storeOnPut(5);
    await sync();
    assert.equal(pool().writeTarget, 9, "queda como escritura sin confirmar");
    await settle();
    assert.equal(pool().status, "REVISAR");
    assert.equal(webQty(), 5, "la página toma el número más bajo mientras se revisa");
    assert.equal(ml.puts.length, 1, "no vuelve a escribir");
  });

  test("una respuesta vieja al escribir (dice el número de antes pero guardó bien) no frena nada", async () => {
    await setup();
    await webSale(1);
    ml.onPut(() => ml.staleReads(ITEM, 0));
    const original = ml.put.bind(ml);
    ml.put = async (itemId, payload) => {
      const r = await original(itemId, payload);
      const body = JSON.parse(await r.text());
      body.available_quantity = 10; // la respuesta todavía muestra el número viejo
      return { ...r, text: async () => JSON.stringify(body) };
    };
    await sync();
    ml.put = original;
    await settle();
    assert.equal(pool().status, "OK");
    assert.equal(webQty(), 9);
    assert.equal(ml.qty(UP), 9);
  });

  test("un cambio grande sin ventas espera una segunda lectura", async () => {
    await setup();
    ml.setQty(UP, 40);
    await sync();
    assert.equal(webQty(), 10, "todavía no");
    clock.advance(31);
    await sync();
    assert.equal(webQty(), 40);
  });

  test("dos publicaciones del mismo pozo cuentan una sola vez", async () => {
    await setup({ items: [ITEM, "MLA1000002"] });
    ml.sell("MLA1000002", 1);
    await sync();
    assert.equal(webQty(), 9);
  });

  test("publicaciones del pozo con números distintos: se reintenta", async () => {
    await setup({ items: [ITEM, "MLA1000002"] });
    ml.staleReads("MLA1000002", 1);
    ml.sell(ITEM, 1);
    await sync();
    assert.equal(webQty(), 10);
    assert.match(pool().lastError, /números distintos/);
    clock.advance(31);
    await sync();
    assert.equal(webQty(), 9);
  });
});

describe("modos y pozos", () => {
  test("OBSERVAR: un pozo activo queda congelado y al volver a ACTIVO aplica lo que pasó", async () => {
    await setup({ mode: "OBSERVAR" });
    ml.sell(ITEM, 2);
    await sync();
    assert.equal(webQty(), 10);
    db.mlAccount[0].mode = "ACTIVO";
    await sync();
    assert.equal(webQty(), 8);
  });

  test("un pozo vinculado sin activar solo se anota en la bitácora", async () => {
    await setup({ active: false });
    ml.sell(ITEM, 1);
    await sync();
    assert.equal(webQty(), 10);
    assert.equal(ml.puts.length, 0);
    const cycle = db.mlCycle.find((c) => c.kind === "OBSERVA");
    assert.ok(cycle, "quedó anotado lo que habría pasado");
    assert.equal(cycle.webAfter, 9);
  });

  test("dos pozos de la misma unidad: una venta en uno se escribe en el otro", async () => {
    await setup();
    ml.addUp("MLAU200", 10).addItem("MLA2000001", { up: "MLAU200", sold: 0 });
    const long = new Date(T0 - 10 * 60 * 1000);
    await fake.mlPool.create({ data: { id: 2, key: "UP:MLAU200", userProductId: "MLAU200", productId: 1, active: true, agreed: 10, agreedSold: { MLA2000001: 0 }, lastRead: { qty: 10, sold: { MLA2000001: 0 } }, lastReadAt: long, lastChangeAt: long } });
    await fake.mlListing.create({ data: { itemId: "MLA2000001", poolId: 2, userProductId: "MLAU200", title: "Parlante premium", status: "active" } });
    ml.sell(ITEM, 1);
    await sync();
    assert.equal(webQty(), 9);
    assert.equal(ml.qty("MLAU200"), 9, "el otro pozo recibió el número");
    await settle();
    assert.equal(ml.qty(UP), 9);
    assert.equal(ml.qty("MLAU200"), 9);
  });

  test("APAGADO: nada corre", async () => {
    await setup({ mode: "APAGADO" });
    ml.sell(ITEM, 1);
    assert.equal((await sync()).skipped, "apagado");
    assert.equal((await mlWorker.runPass(ctx())).skipped, "apagado");
    assert.equal(webQty(), 10);
  });

  test("sin ML_SYNC_ENABLED el trabajador no hace nada", async () => {
    await setup();
    assert.equal((await mlWorker.runPass({ ...ctx(), cfg: { ...cfg, enabled: false } })).skipped, "deshabilitado");
  });
});

describe("el trabajador", () => {
  test("el listado conserva el SKU base y el de la variante si ML todavía no informó su SKU", async () => {
    await setup();
    db.product[0].sku = "GP-40_HT-405";
    const variant = await fake.productVariant.create({ data: { productId: 1, sku: "NEGRA405", stock: 1 } });
    db.mlPool[0].variantId = variant.id;
    const [card] = await mlPools.listPools();
    assert.equal(card.unit.productSku, "GP-40_HT-405");
    assert.equal(card.unit.sku, "NEGRA405");
  });

  test("el listado muestra el stock de Mercado Libre más nuevo: el del motor o el de «Traer publicaciones»", async () => {
    // 14/12/2026: el Rojo quedó en 0 (lectura del motor de cuando estaba vinculado) con 50 en ML y ya traído
    await setup({ mlQty: 0 });
    const [listing] = db.mlListing;
    listing.quantity = 50;
    listing.lastSeenAt = new Date(T0); // traída después de la lectura del motor (T0 − 10 min)
    let [card] = await mlPools.listPools();
    assert.deepEqual([card.mlQty, card.mlQtyFrom], [50, "traer"]);

    listing.lastSeenAt = new Date(T0 - 60 * 60 * 1000); // traída antes: manda el motor
    [card] = await mlPools.listPools();
    assert.deepEqual([card.mlQty, card.mlQtyFrom], [0, "motor"]);

    db.mlPool[0].lastRead = null; // nunca leída por el motor: la de «Traer publicaciones»
    [card] = await mlPools.listPools();
    assert.deepEqual([card.mlQty, card.mlQtyFrom], [50, "traer"]);

    listing.quantity = null; // sin ningún número
    [card] = await mlPools.listPools();
    assert.deepEqual([card.mlQty, card.mlQtyFrom], [null, null]);
  });

  test("actualiza las pestañas Activas y Pausadas aunque el stock siga igual", async () => {
    await setup({ items: [ITEM, "MLA1000002"] });
    db.mlListing[0].status = "paused";
    ml.items.get("MLA1000002").status = "paused";
    await sync();
    assert.deepEqual(db.mlListing.map((l) => l.status), ["active", "paused"]);
    assert.equal(ml.puts.length, 0);
    assert.equal(webQty(), 10);
  });

  test("toma lo marcado, lo vencido y un barrido, y baja la marca", async () => {
    await setup();
    db.mlPool[0].dirty = true;
    ml.sell(ITEM, 1);
    const r = await mlWorker.runPass(ctx());
    assert.equal(r.units, 1);
    assert.equal(webQty(), 9);
    assert.equal(pool().dirty, false);
  });

  test("un cambio de stock de la página marca los pozos activos; uno de Mercado Libre no", async () => {
    await setup();
    mlWorker.configure({ ...ctx(), cfg: { ...cfg, enabled: false } }); // que no arranque una pasada sola
    await mlWorker.onStockCommitted([{ productId: 1, variantId: null, reasons: ["VENTA_ML"] }], cfg);
    assert.equal(pool().dirty, false);
    await mlWorker.onStockCommitted([{ productId: 1, variantId: null, reasons: ["VENTA"] }], { ...cfg, enabled: true });
    assert.equal(pool().dirty, true);
    mlWorker.configure({});
  });
});

describe("activar un vínculo", () => {
  beforeEach(() => setup({ web: 7, mlQty: 10, active: false }));

  test("queda el número de Mercado Libre", async () => {
    const r = await mlPools.activatePool(1, { choice: "ml" }, "Dueño", ctx());
    assert.equal(r.ok, true);
    assert.equal(webQty(), 10);
    assert.deepEqual(reasons(), ["VINCULO_ML:3"]);
    assert.equal(pool().active, true);
  });

  test("queda el número de la página: el motor lo escribe en Mercado Libre", async () => {
    await mlPools.activatePool(1, { choice: "web" }, "Dueño", ctx());
    assert.equal(webQty(), 7);
    await settle();
    assert.equal(ml.qty(UP), 7);
  });

  test("queda un número escrito a mano", async () => {
    await mlPools.activatePool(1, { choice: "number", number: "5" }, "Dueño", ctx());
    await settle();
    assert.equal(webQty(), 5);
    assert.equal(ml.qty(UP), 5);
  });

  test("números inválidos y productos ilimitados se rechazan", async () => {
    assert.equal((await mlPools.activatePool(1, { choice: "number", number: "-1" }, "Dueño", ctx())).ok, false);
    assert.equal((await mlPools.activatePool(1, { choice: "number", number: "3.5" }, "Dueño", ctx())).ok, false);
    assert.equal((await mlPools.activatePool(1, { choice: "otro" }, "Dueño", ctx())).ok, false);
    db.product[0].stockUnlimited = true;
    const r = await mlPools.activatePool(1, { choice: "ml" }, "Dueño", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /ilimitado/);
  });

  test("un pozo en REVISAR se resuelve eligiendo el número", async () => {
    db.mlPool[0].status = "REVISAR";
    db.mlPool[0].active = true;
    const r = await mlPools.resolvePool(1, { choice: "ml" }, "Dueño", ctx());
    assert.equal(r.ok, true);
    assert.equal(pool().status, "OK");
    assert.equal(webQty(), 10);
  });

  test("vincular un producto con variantes pide la variante", async () => {
    db.mlPool[0].productId = null;
    await fake.product.create({ data: { id: 2, name: "Funda" } });
    await fake.productVariant.create({ data: { id: 21, productId: 2, stock: 3, combination: [{ name: "Color", value: "Negro" }] } });
    assert.equal((await mlPools.linkPool(1, { productId: 2 }, "Dueño")).ok, false);
    const r = await mlPools.linkPool(1, { productId: 2, variantId: 21 }, "Dueño");
    assert.equal(r.ok, true);
    assert.equal(pool().variantId, 21);
    assert.equal(pool().active, false, "vincular no activa: hay que elegir el número");
  });
});

// ── Casos que encontró la revisión del 11/11/2026 ────────────────────────────
describe("revisión: escrituras sin respuesta y lecturas viejas", () => {
  beforeEach(() => setup());

  test("escritura sin respuesta que entró, con una lectura vieja al cerrar: no se descuenta dos veces", async () => {
    await webSale(1);                                   // página 9
    ml.failNextPut("timeout-after");                    // entra, pero sin respuesta
    ml.onPut(() => ml.staleReads(ITEM, 1));              // la próxima lectura todavía muestra 10
    await sync();
    await settle(8);
    assert.equal(webQty(), 9);
    assert.equal(ml.qty(UP), 9);
  });

  test("lo mismo con una carga en la página (10 → 15): no aparece un +5 fantasma", async () => {
    await stock.adjustStock({ productId: 1, setTo: 15, reason: stock.REASONS.AJUSTE });
    ml.failNextPut("timeout-after");
    ml.onPut(() => ml.staleReads(ITEM, 1));
    await sync();
    await settle(8);
    assert.equal(webQty(), 15);
    assert.equal(ml.qty(UP), 15);
  });

  test("una lectura vieja después de cerrar la escritura no mueve la página", async () => {
    const before = ml.itemJson(ITEM);
    await webSale(1);
    await sync();                                       // escribe 9
    clock.advance(25); await sync();                    // lee 9: espera
    clock.advance(25); await sync();                    // quieto: cierra
    assert.equal(pool().writeTarget, null);
    ml.stale.set(ITEM, { left: 1, snapshot: before });  // Mercado Libre sirve una vez el número viejo
    clock.advance(25); await sync();
    assert.equal(webQty(), 9, "no se copia la lectura vieja");
    clock.advance(25); await sync();
    assert.equal(webQty(), 9);
    assert.deepEqual(reasons(), ["VENTA:-1"]);
  });
});

describe("revisión: una pasada cortada no deja el pozo olvidado", () => {
  beforeEach(() => setup());
  // Sin barrido: solo lo que pide la cola (dirty / nextAttemptAt).
  const queued = async () => { db.mlAccount[0].lastSweepAt = clock.now(); return (await mlWorker.runPass(ctx())).units; };

  test("falla al renovar el token", async () => {
    db.mlAccount[0].tokenExpiresAt = new Date(clock.t + 30 * 1000);
    const original = ml.oauth.bind(ml);
    ml.oauth = () => ({ ok: false, status: 503, headers: { get: () => null }, text: async () => "{}" });
    await webSale(1);
    pool().dirty = true;
    await queued();
    ml.oauth = original;
    clock.advance(130);
    assert.equal(await queued(), 1, "sigue en la cola");
    await settle();
    assert.equal(ml.qty(UP), 9);
  });

  test("429 al releer justo antes de escribir", async () => {
    await webSale(1);
    pool().dirty = true;
    ml.readFailures.push(null, 429);                    // la primera lectura anda, la relectura no
    await queued();
    clock.advance(130);
    assert.equal(await queued(), 1);
  });

  test("429 en la primera lectura", async () => {
    await webSale(1);
    pool().dirty = true;
    ml.failReads(429);
    await queued();
    clock.advance(130);
    assert.equal(await queued(), 1);
  });

  test("dos 429 seguidos al escribir: el freno crece", async () => {
    await webSale(1);
    pool().dirty = true;
    ml.failNextPut(429);
    await mlWorker.runPass(ctx());
    assert.equal(db.mlAccount[0].pauseLevel, 1);
    clock.advance(61);
    ml.failNextPut(429);
    await mlWorker.runPass(ctx());
    assert.equal(db.mlAccount[0].pauseLevel, 2);
    assert.ok(db.mlAccount[0].pausedUntil - clock.now() >= 2 * 60 * 1000, "la segunda vez frena 2 minutos");
  });
});

describe("revisión: resolver y desactivar no pierden ventas", () => {
  test("ventas en Mercado Libre mientras el pozo estaba frenado: se descuentan al resolver con el número de la página", async () => {
    await setup();
    Object.assign(pool(), { status: "REVISAR", review: { reason: "x", ml: 10, web: 10 } });
    ml.sell(ITEM, 2);                                   // la publicación sigue vendiendo: 8
    await sync();                                       // frenado: no pasa nada
    const peek = await mlPools.peekPool(1, ctx());
    assert.deepEqual([peek.ml, peek.missedSales, peek.webAfterSales], [8, 2, 8], "la ventana muestra los números de ahora");
    const r = await mlPools.resolvePool(1, { choice: "web" }, "Dueño", ctx());
    assert.equal(r.ok, true);
    assert.equal(r.number, 8);
    await settle(4);
    assert.equal(webQty(), 8);
    assert.equal(ml.qty(UP), 8);
    assert.deepEqual(reasons(), ["VENTA_ML:-2"]);
  });

  test("desactivar con una escritura sin cerrar espera, y después no se pierde la venta pisada", async () => {
    await setup();
    await webSale(1);                                   // página 9
    ml.onPut(() => ml.sell(ITEM, 1));                   // una venta en Mercado Libre queda pisada
    await sync();
    const r = await mlPools.deactivatePool(1);
    assert.equal(r.ok, false);
    assert.equal(r.status, 409);
    await settle();
    assert.equal((await mlPools.deactivatePool(1)).ok, true, "ya cerrada, se puede desactivar");
    assert.equal(webQty(), 8);
    assert.equal(ml.qty(UP), 8);
  });
});

describe("revisión: otros", () => {
  test("producto que se vende muy seguido: igual se escribe pasado el tiempo máximo", async () => {
    await setup({ web: 100, mlQty: 100, sold: 0 });
    await webSale(1);                                   // página 99: hay que escribir
    let mlSales = 0;
    for (let i = 0; i < 40 && ml.puts.length === 0; i++) {
      ml.sell(ITEM, 1); mlSales++;                      // una venta en Mercado Libre cada 10 segundos
      clock.advance(10);
      await sync();
    }
    assert.ok(ml.puts.length >= 1, "escribió aunque nunca estuvo quieto 20 segundos");
    await settle(16);                                   // después se calma
    assert.equal(webQty(), 100 - 1 - mlSales);
    assert.equal(ml.qty(UP), 100 - 1 - mlSales);
  });
});

// Variaciones del modelo viejo (11/12/2026): los colores adentro de una publicación. Cada color es su pozo
// (IV:publicación:variación). Para escribir uno, Mercado Libre pide la lista de TODOS y borra el que no va.
describe("colores adentro de la publicación (variaciones del modelo viejo)", () => {
  const VITEM = "MLA2000001";
  const VKEY = `${VITEM}:111`;
  async function setupVar({ web = 5, active = true } = {}) {
    await setup({ web, mlQty: 5, active });
    ml.addItem(VITEM, { sold: 7, variations: [
      { id: 111, available_quantity: 5, sold_quantity: 3 },
      { id: 222, available_quantity: 8, sold_quantity: 4 },
    ] });
    Object.assign(db.mlPool[0], { key: `IV:${VITEM}:111`, userProductId: null, agreed: 5, agreedSold: { [VKEY]: 3 }, lastRead: { qty: 5, sold: { [VKEY]: 3 } } });
    Object.assign(db.mlListing[0], { itemId: VITEM, variationId: "111", userProductId: null });
  }
  const color = (id) => ml.variation(VITEM, id);
  const stopped = () => db.siteConfig.find((r) => r.key === "mlVariationWritesStopped");

  test("se activa, y una venta en la página escribe solo ese color mandando todos", async () => {
    await setupVar({ active: false });
    const r = await mlPools.activatePool(1, { choice: "web" }, "Dueño", ctx());
    assert.equal(r.ok, true, r.error);
    await settle(2);
    await webSale(1);                                   // página 4
    await settle();
    assert.equal(webQty(), 4);
    assert.equal(color(111).available_quantity, 4);
    assert.equal(color(222).available_quantity, 8, "el otro color no se tocó");
    assert.equal(ml.puts.length, 1);
    assert.deepEqual(ml.puts[0].sentIds.sort(), ["111", "222"], "se mandaron todos los colores");
    assert.equal(stopped(), undefined);
    assert.equal(alerts.length, 0);
    assert.equal(pool().writeTarget, null, "la escritura quedó cerrada");
  });

  test("una venta de ese color en Mercado Libre baja la página; la de otro color no", async () => {
    await setupVar();
    ml.sellVariation(VITEM, 222, 2);
    await sync();
    assert.equal(webQty(), 5);
    ml.sellVariation(VITEM, 111, 1);
    await sync();
    assert.equal(webQty(), 4);
    assert.deepEqual(reasons(), ["VENTA_ML:-1"]);
    assert.equal(ml.puts.length, 0);
  });

  test("si Mercado Libre pierde un color al escribir: se frenan todas, se avisa y no se puede activar otra", async () => {
    await setupVar();
    ml.dropVariationOnPut = 222;
    await webSale(1);
    await settle();
    assert.equal(color(222), null, "Mercado Libre perdió el color 222");
    assert.ok(stopped(), "quedó frenado");
    assert.match(JSON.parse(stopped().value).reason, /222/);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].message, /MLA2000001.*222/);
    assert.equal(ml.puts.length, 1);

    await webSale(1);                                   // otra venta en la página: ya no se escribe
    await settle();
    assert.equal(ml.puts.length, 1);
    assert.match(pool().lastError, /^Frenado: /);
    assert.equal(color(111).available_quantity, 4);

    assert.equal((await mlPools.deactivatePool(1)).ok, true);
    const r = await mlPools.activatePool(1, { choice: "web" }, "Dueño", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /frenadas/);
  });

  test("escritura directa: color que ya no está no se escribe, y sin poder releer no se da por buena", async () => {
    await setupVar();
    const api = require("../src/services/ml/mlApi");
    const { access } = ml.issueTokens();
    const gone = await api.putItemQuantity(access, VITEM, "999", 2, { fetchImpl: ml.fetch });
    assert.equal(gone.ok, false);
    assert.match(gone.message, /999/);
    assert.equal(ml.puts.length, 0);

    ml.afterPut(() => ml.failReads(500, 2));
    const blind = await api.putItemQuantity(access, VITEM, "111", 2, { fetchImpl: ml.fetch });
    assert.equal(blind.ok, false);
    assert.equal(blind.kind, "transient");
    assert.equal(color(111).available_quantity, 2, "Mercado Libre sí lo guardó");

    const ok = await api.putItemQuantity(access, VITEM, "111", 3, { fetchImpl: ml.fetch });
    assert.deepEqual([ok.ok, ok.stored, ok.lost], [true, 3, []]);
  });

  test("si al escribir un color Mercado Libre no contesta, se avisa para revisarlo", async () => {
    await setupVar();
    ml.failNextPut("timeout-after");
    await webSale(1);
    await settle();
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].message, /todos sus colores/);
    assert.equal(stopped(), undefined, "no se frena por una respuesta que no llegó");
    assert.equal(color(111).available_quantity, 4);
    assert.equal(webQty(), 4);
  });
});

// Packs (09/12/2026): una venta de la publicación son varias unidades de la página.
describe("packs: una venta en Mercado Libre son varias unidades de la página", () => {
  const PACK_UP = "MLAU500";
  const PACK_ITEM = "MLA1000500";
  // Además del pozo 1 (si se pide), un pozo 2 que es un pack de 5 del mismo producto.
  async function withPack({ web, packs, single = false }) {
    await setup({ web, mlQty: web });
    if (!single) { db.mlPool.length = 0; db.mlListing.length = 0; }
    ml.addUp(PACK_UP, packs);
    ml.addItem(PACK_ITEM, { up: PACK_UP, sold: 2 });
    const long = new Date(T0 - 10 * 60 * 1000);
    await fake.mlPool.create({ data: {
      id: 2, key: `UP:${PACK_UP}`, userProductId: PACK_UP, productId: 1, variantId: null, active: true, status: "OK", unitsPerSale: 5,
      agreed: packs, agreedSold: { [PACK_ITEM]: 2 }, lastRead: { qty: packs, sold: { [PACK_ITEM]: 2 } }, lastReadAt: long, lastChangeAt: long,
    } });
    await fake.mlListing.create({ data: { itemId: PACK_ITEM, variationId: "", poolId: 2, userProductId: PACK_UP, title: "Pack X5", status: "active" } });
  }

  test("se vende un pack de 5: la página baja 5 y no se escribe nada", async () => {
    await withPack({ web: 50, packs: 10 });
    ml.sell(PACK_ITEM, 1);
    await sync();
    assert.equal(webQty(), 45);
    assert.equal(ml.qty(PACK_UP), 9);
    assert.deepEqual(reasons(), ["VENTA_ML:-5"]);
    assert.equal(ml.puts.length, 0, "45 / 5 = 9: Mercado Libre ya está bien");
  });

  test("se venden sueltos en la página: a Mercado Libre va la página dividida 5, para abajo", async () => {
    await withPack({ web: 50, packs: 10 });
    await webSale(3);                    // 47 → 9 packs
    await settle();
    assert.equal(ml.qty(PACK_UP), 9);
    assert.equal(webQty(), 47, "la página no se toca al escribir");
    const puts = ml.puts.length;
    await webSale(1);                    // 46 → siguen siendo 9 packs
    await settle();
    assert.equal(ml.puts.length, puts, "no cambia la cantidad de packs: no se escribe");
    assert.equal(ml.qty(PACK_UP), 9);
  });

  test("carga a mano de packs en Mercado Libre: la página sube por 5", async () => {
    await withPack({ web: 50, packs: 10 });
    ml.setQty(PACK_UP, 12);
    await sync();
    assert.equal(webQty(), 60);
    assert.deepEqual(reasons(), ["CAMBIO_ML:10"]);
  });

  test("el suelto y el pack comparten el stock del mismo producto", async () => {
    await withPack({ web: 50, packs: 10, single: true });
    ml.sell(PACK_ITEM, 1);               // un pack: −5 en la página
    await settle();
    assert.equal(webQty(), 45);
    assert.equal(ml.qty(UP), 45, "a la publicación del suelto se le escribe 45");
    assert.equal(ml.qty(PACK_UP), 9);
    ml.sell(ITEM, 2);                    // dos sueltos: −2
    await settle();
    assert.equal(webQty(), 43);
    assert.equal(ml.qty(UP), 43);
    assert.equal(ml.qty(PACK_UP), 8, "43 / 5 = 8 packs");
  });

  test("activar un pack: 'el de Mercado Libre' deja la página en packs × 5", async () => {
    const mlPools = require("../src/services/ml/mlPools");
    await withPack({ web: 64, packs: 20 });
    pool(2).active = false;
    const peek = await mlPools.peekPool(2, ctx());
    assert.deepEqual([peek.ml, peek.mlUnits, peek.unitsPerSale, peek.web], [20, 100, 5, 64]);
    const r = await mlPools.activatePool(2, { choice: "ml" }, "Ana", ctx());
    assert.equal(r.ok, true, r.error);
    assert.equal(webQty(), 100);
    pool(2).active = false;
    const w = await mlPools.activatePool(2, { choice: "web" }, "Ana", ctx());
    assert.equal(w.ok, true, w.error);
    await settle();
    assert.equal(ml.qty(PACK_UP), 20);
  });
});

// Surtidos (09/12/2026): un solo sentido, de la página a Mercado Libre.
describe("surtidos: Mercado Libre recibe la suma de las variantes de la página", () => {
  const mlAssorted = require("../src/services/ml/mlAssorted");
  const mlPools = require("../src/services/ml/mlPools");
  const mlSales = require("../src/services/ml/mlSales");
  const A_UP = "MLAU700";
  const A_ITEM = "MLA1000700";
  async function assorted({ mlQty = 1971, linkedAt = new Date(T0 - 3600 * 1000) } = {}) {
    await setup({ web: 0, mlQty: 0 });
    db.mlPool.length = 0; db.mlListing.length = 0; db.mlSale = [];
    await fake.product.create({ data: { id: 7, name: "CABLE", stock: 0, cost: 800 } });
    db.productVariant.push({ id: 71, productId: 7, stock: 200, active: true, combination: [{ name: "Color", value: "Negro" }] }, { id: 72, productId: 7, stock: 144, active: true, combination: [{ name: "Color", value: "Rojo" }] });
    ml.addUp(A_UP, mlQty);
    ml.addItem(A_ITEM, { up: A_UP, sold: 3 });
    await fake.mlPool.create({ data: { id: 9, key: `UP:${A_UP}`, userProductId: A_UP, productId: 7, variantId: null, active: false, status: "OK", assorted: true, unitsPerSale: 1, linkedAt } });
    await fake.mlListing.create({ data: { itemId: A_ITEM, variationId: "", poolId: 9, userProductId: A_UP, title: "Cable", status: "active" } });
  }
  const sale = (id, qty, at, picked) => db.mlSale.push({ id: db.mlSale.length + 1, orderId: id, status: "paid", dateCreated: new Date(at), total: 1, items: [{ itemId: A_ITEM, variationId: null, quantity: qty, ...(picked ? { picked } : {}) }] });

  test("al activarlo, a Mercado Libre va la suma de los colores; la página no se toca", async () => {
    await assorted();
    const r = await mlPools.activatePool(9, {}, "Ana", ctx());
    assert.equal(r.ok, true, r.error);
    assert.equal(r.number, 344);
    await mlAssorted.sync(ctx());
    assert.equal(ml.qty(A_UP), 344);
    assert.deepEqual(db.productVariant.map((v) => v.stock), [200, 144]);
    assert.equal(db.movements.length, 0);
  });

  test("una venta sin descontar se resta; al descontarla el número queda igual; las anteriores al vínculo no cuentan", async () => {
    await assorted();
    pool(9).active = true;
    sale("2000000000000001", 2, T0 - 60 * 1000);                       // después del vínculo, sin descontar
    sale("2000000000000002", 50, T0 - 48 * 3600 * 1000);               // antes del vínculo: ya se descontó a mano
    await mlAssorted.sync(ctx());
    assert.equal(ml.qty(A_UP), 342, "344 − 2 vendidas sin descontar");
    const d = await mlSales.deductAssorted("2000000000000001", 0, [{ variantId: 71, qty: 2 }], "Ana");
    assert.equal(d.ok, true, d.error);
    await mlAssorted.sync(ctx());
    assert.equal(ml.qty(A_UP), 342, "198 + 144, ya sin pendientes");
  });

  test("una venta por la web baja el número de Mercado Libre; sin activar o fuera de Activo no escribe", async () => {
    await assorted();
    await mlAssorted.sync(ctx());
    assert.equal(ml.qty(A_UP), 1971, "sin activar no se toca");
    pool(9).active = true;
    db.productVariant[1].stock = 140;
    await mlAssorted.sync(ctx());
    assert.equal(ml.qty(A_UP), 340);
    db.mlAccount[0].mode = "OBSERVAR";
    db.productVariant[1].stock = 100;
    assert.equal((await mlAssorted.sync(ctx())).skipped, "no_activo");
    assert.equal(ml.qty(A_UP), 340);
  });

  test("con una variante de stock ilimitado no hay número: no se activa", async () => {
    await assorted();
    db.productVariant[0].stockUnlimited = true;
    assert.match((await mlPools.activatePool(9, {}, "Ana", ctx())).error, /ilimitado/);
  });

  test("el motor de stock compartido no levanta los surtidos", async () => {
    await assorted();
    pool(9).active = true; pool(9).dirty = true;
    const r = await mlWorker.runPass(ctx());
    assert.equal(r.units, 0);
  });
});

// "Se consigue del proveedor" (10/12/2026, utils/depotStock.js): ∞ en la web que cuenta lo del depósito. Mercado
// Libre muestra el depósito (nunca menos de 0) + el colchón, así la publicación no se pausa cuando se termina.
describe("se consigue del proveedor: Mercado Libre muestra el depósito + el colchón", () => {
  test("se le escribe lo del depósito más 10", async () => {
    await setup({ web: 3, mlQty: 3, unlimited: true, depotBuffer: 10 });
    await settle();
    assert.equal(webQty(), 3);
    assert.equal(ml.qty(UP), 13);
  });

  test("una venta en la web baja el depósito y Mercado Libre baja igual", async () => {
    await setup({ web: 3, mlQty: 13, unlimited: true, depotBuffer: 10 });
    await webSale(1);
    await settle();
    assert.equal(webQty(), 2);
    assert.equal(ml.qty(UP), 12);
  });

  test("con el depósito en 0 una venta en Mercado Libre lo deja negativo y se le vuelve a escribir el colchón", async () => {
    await setup({ web: 0, mlQty: 10, unlimited: true, depotBuffer: 10 });
    ml.sell(ITEM, 1);
    await sync();
    assert.equal(webQty(), -1, "vendido sin tenerlo: hay que comprarlo");
    assert.deepEqual(reasons(), ["VENTA_ML:-1"]);
    await settle();
    assert.equal(ml.qty(UP), 10, "la publicación sigue vendiendo");
    assert.ok(!alerts.some((a) => /Sobreventa/.test(a.message)), "no es una sobreventa");
  });

  test("activar: queda lo del depósito; 'lo de Mercado Libre' no (trae el colchón adentro)", async () => {
    await setup({ web: 4, mlQty: 20, unlimited: true, depotBuffer: 10, active: false });
    const no = await mlPools.activatePool(1, { choice: "ml" }, "Dueño", ctx());
    assert.equal(no.ok, false);
    assert.match(no.error, /se consigue del proveedor/);
    assert.equal(webQty(), 4);
    const r = await mlPools.activatePool(1, { choice: "web" }, "Dueño", ctx());
    assert.equal(r.ok, true);
    await settle();
    assert.equal(webQty(), 4);
    assert.equal(ml.qty(UP), 14);
  });

  test("el ∞ de siempre sigue sin poder activarse, y el mensaje dice cómo hacerlo", async () => {
    await setup({ web: 4, mlQty: 20, unlimited: true, active: false });
    const r = await mlPools.activatePool(1, { choice: "web" }, "Dueño", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /depósito/);
  });

  test("desde la ventana de activar: un ∞ de siempre pasa a contar el depósito con lo escrito", async () => {
    await setup({ web: 37, mlQty: 14, unlimited: true, active: false });
    // Sin escribir el número no se puede
    const no = await mlPools.activatePool(1, { choice: "web", countDepot: true }, "Dueño", ctx());
    assert.equal(no.ok, false);
    assert.match(no.error, /cuánto hay en el depósito/);
    assert.equal(db.product[0].depotBuffer, null);
    const r = await mlPools.activatePool(1, { choice: "number", number: "4", countDepot: true }, "Dueño", ctx());
    assert.equal(r.ok, true, r.error);
    assert.deepEqual([r.number, r.buffer, r.mlWill], [4, 10, 14]);
    assert.deepEqual([db.product[0].stockUnlimited, db.product[0].depotBuffer, webQty()], [true, 10, 4]);
    await settle();
    assert.equal(ml.qty(UP), 14, "4 del depósito + 10");
    // Una venta en la web baja los dos
    await webSale(1);
    await settle();
    assert.deepEqual([webQty(), ml.qty(UP)], [3, 13]);
  });
});
