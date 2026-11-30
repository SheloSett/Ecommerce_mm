// Arreglos de la revisión de la rama de Mercado Libre (30/11/2026). Cada test reproduce el caso que la
// revisión encontró y fija el comportamiento correcto. Base y Mercado Libre simulados (como mlSync.test.js).
// Correr con: npm test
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
stub(require.resolve("../src/services/errorAlerts.service"), { reportError: () => {} });

const { seal } = require("../src/utils/secretBox");
const stock = require("../src/services/stock.service");
const mlSync = require("../src/services/ml/mlSync");
const mlWorker = require("../src/services/ml/mlWorker");
const mlPools = require("../src/services/ml/mlPools");
const mlListings = require("../src/services/ml/mlListings");
const { DEFAULTS } = require("../src/services/ml/mlRules");

const T0 = Date.parse("2026-11-20T15:00:00Z");
const cfg = {
  enabled: true, appId: "1234567890", clientSecret: "secreto-app", redirectUri: "https://tienda.example/admin/mercadolibre/conectar",
  webhookToken: "w".repeat(32), expectedUserId: "123456789", pkce: true,
};
let ml;
const ctx = () => ({ now: () => clock.now(), fetchImpl: ml.fetch, cfg, sleep: null, opts: DEFAULTS });

async function setup(mode = "ACTIVO") {
  clock = { t: T0, now() { return new Date(this.t); }, advance(secs) { this.t += secs * 1000; } };
  db = { mlAccount: [], mlPool: [], mlListing: [], mlCycle: [], product: [], productVariant: [], movements: [] };
  ml = new FakeMl();
  const { access, refresh } = ml.issueTokens();
  await fake.mlAccount.create({
    data: {
      id: 1, mlUserId: cfg.expectedUserId, nickname: "TIENDA", status: "CONECTADA", mode,
      accessToken: seal("ml.access_token", access), refreshToken: seal("ml.refresh_token", refresh),
      tokenExpiresAt: new Date(T0 + 5 * 3600 * 1000),
    },
  });
  mlWorker.configure({ cfg: { ...cfg, enabled: false } });
}
// Pozo vinculado y compartiendo stock, con los dos lados de acuerdo.
async function addLinked({ id, item, up, web, mlQty, sold, lastReadAt, active = true, status = "OK" }) {
  ml.addUp(up, mlQty);
  ml.addItem(item, { up, sold });
  await fake.product.create({ data: { id, name: `P${id}`, stock: web } });
  const long = new Date(T0 - 10 * 60 * 1000);
  await fake.mlPool.create({
    data: {
      id, key: `UP:${up}`, userProductId: up, productId: id, variantId: null, active, status,
      agreed: mlQty, agreedSold: { [item]: sold }, lastRead: { qty: mlQty, sold: { [item]: sold } }, lastReadAt: lastReadAt || long, lastChangeAt: long,
    },
  });
  await fake.mlListing.create({ data: { itemId: item, variationId: "", poolId: id, userProductId: up, title: `P${id}`, status: "active" } });
}
const prod = (id) => db.product.find((p) => p.id === id);
const pool = (id) => db.mlPool.find((p) => p.id === id);
const unit = (id) => ({ productId: id, variantId: null });

describe("barrido", () => {
  beforeEach(() => setup());

  test("un pozo que no se puede leer no acapara el barrido: los demás se siguen revisando", async () => {
    await addLinked({ id: 1, item: "MLA1000001", up: "MLAU100", web: 10, mlQty: 10, sold: 5, lastReadAt: new Date(T0 - 20 * 60 * 1000) });
    await addLinked({ id: 2, item: "MLA1000002", up: "MLAU200", web: 10, mlQty: 10, sold: 5, lastReadAt: new Date(T0 - 15 * 60 * 1000) });
    ml.items.get("MLA1000001").status = "under_review"; // el 1 no se puede leer
    ml.sell("MLA1000002", 1); // venta en el 2 cuyo aviso se perdió (no queda marcado)
    for (let i = 0; i < 30; i++) {
      clock.advance(61);
      await mlWorker.runPass(ctx());
    }
    assert.equal(prod(2).stock, 9, "el barrido releyó el 2 y la página copió la venta");
    assert.ok(pool(1).attempts <= 7, `el 1 respeta su espera entre reintentos (intentos: ${pool(1).attempts})`);
  });
});

describe("acciones del panel sobre un vínculo activo", () => {
  beforeEach(() => setup());

  test("activar uno que ya comparte stock se rechaza y no borra la cuenta de una escritura en camino", async () => {
    await addLinked({ id: 1, item: "MLA1000001", up: "MLAU100", web: 10, mlQty: 10, sold: 5 });
    await stock.adjustStock({ productId: 1, delta: -1, reason: stock.REASONS.VENTA }); // venta en la web: 9
    ml.onPut(() => ml.sell("MLA1000001", 1)); // venta en ML justo antes del PUT (la escritura la pisa)
    await mlSync.syncUnit(unit(1), ctx());
    assert.equal(pool(1).writeTarget, 9);

    const r = await mlPools.activatePool(1, { choice: "web" }, "admin", ctx());
    assert.equal(r.ok, false);
    assert.equal(r.status, 409);

    for (let i = 0; i < 6; i++) { clock.advance(25); await mlSync.syncUnit(unit(1), ctx()); }
    assert.equal(prod(1).stock, 8, "10 - 1 en la web - 1 en Mercado Libre");
  });

  test("desvincular uno activo se rechaza: primero hay que desactivarlo", async () => {
    await addLinked({ id: 1, item: "MLA1000001", up: "MLAU100", web: 10, mlQty: 10, sold: 5 });
    const r = await mlPools.unlinkPool(1);
    assert.equal(r.ok, false);
    assert.equal(pool(1).productId, 1, "sigue vinculado");
    assert.equal((await mlPools.deactivatePool(1)).ok, true);
    assert.equal((await mlPools.unlinkPool(1)).ok, true);
    assert.equal(pool(1).productId, null);
  });

  test("en Apagado no se activa (cambiaría el stock de la página)", async () => {
    await setup("APAGADO");
    await addLinked({ id: 1, item: "MLA1000001", up: "MLAU100", web: 10, mlQty: 7, sold: 5, active: false });
    const r = await mlPools.activatePool(1, { choice: "ml" }, "admin", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /Apagado/);
    assert.equal(prod(1).stock, 10);
  });
});

describe("resolver con el número de la página", () => {
  beforeEach(() => setup());

  test("cuenta las ventas de Mercado Libre desde lo que la página aplicó, no desde la última lectura", async () => {
    await addLinked({ id: 1, item: "MLA1000001", up: "MLAU100", web: 20, mlQty: 20, sold: 100 });
    // En ML: 2 ventas y una baja a mano grande: queda en espera (hold) y la página no aplica nada.
    ml.sell("MLA1000001", 2);
    ml.setQty("MLAU100", 8);
    await mlSync.syncUnit(unit(1), ctx());
    assert.equal(prod(1).stock, 20);
    // La publicación pasa a otro producto de ML: el pozo queda frenado.
    ml.addUp("MLAU999", 8);
    ml.items.get("MLA1000001").user_product_id = "MLAU999";
    clock.advance(25);
    await mlSync.syncUnit(unit(1), ctx());
    assert.equal(pool(1).status, "REVISAR");
    // Vuelve a su producto y se resuelve con "la página": se descuentan las 2 ventas.
    ml.items.get("MLA1000001").user_product_id = "MLAU100";
    const peek = await mlPools.peekPool(1, ctx());
    assert.equal(peek.missedSales, 2);
    const r = await mlPools.resolvePool(1, { choice: "web" }, "admin", ctx());
    assert.equal(r.ok, true, r.error);
    assert.equal(prod(1).stock, 18);
    await mlWorker.kick(ctx()); // la pasada que dispara Resolver termina acá y no en el test siguiente
  });

  test("no descuenta dos veces lo que ya se bajó al frenar el pozo", () => {
    const frenado = {
      writeTarget: 9, writeBase: { qty: 10, sold: { A: 5 } }, agreedSold: { A: 3 },
      review: { lowered: 2 },
    };
    // Desde la escritura (A:5) hubo 2 ventas, y al frenarlo ya se le bajaron 2 a la página.
    assert.equal(mlPools.missedSalesFor(frenado, { A: 7 }), 0);
    assert.equal(mlPools.missedSalesFor(frenado, { A: 8 }), 1);
    // Sin escritura en camino se cuenta desde lo acordado.
    assert.equal(mlPools.missedSalesFor({ writeTarget: null, agreedSold: { A: 3 } }, { A: 7 }), 4);
    // Sin datos para comparar: 0, nunca negativo.
    assert.equal(mlPools.missedSalesFor({ writeTarget: null, agreedSold: null }, { A: 7 }), 0);
  });
});

describe("publicación que pasó a otro grupo", () => {
  beforeEach(() => setup());

  test("Resolver explica qué hacer en vez de fallar con 'el pozo no tiene publicaciones'", async () => {
    await addLinked({ id: 1, item: "MLA1000001", up: "MLAU100", web: 10, mlQty: 10, sold: 5 });
    ml.addUp("MLAU999", 10);
    ml.items.get("MLA1000001").user_product_id = "MLAU999";
    await mlListings.refreshListings(ctx());
    assert.equal(db.mlListing.filter((l) => l.poolId === 1).length, 0, "la publicación se fue al pozo nuevo");

    const peek = await mlPools.peekPool(1, ctx());
    assert.equal(peek.ok, false);
    assert.match(peek.error, /pasó esta publicación a otro grupo.*desactivá y desvinculá/);
    const r = await mlPools.resolvePool(1, { choice: "web" }, "admin", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /otro grupo/);
  });
});

describe("pozo en ERROR", () => {
  beforeEach(() => setup());

  test("si difiere con la página no queda reservando una revisión cada 2 minutos para siempre", async () => {
    await addLinked({ id: 1, item: "MLA1000001", up: "MLAU100", web: 9, mlQty: 10, sold: 5, status: "ERROR" });
    await mlSync.syncUnit(unit(1), ctx());
    assert.equal(pool(1).nextAttemptAt, null);
    assert.equal(ml.puts.length, 0, "a un pozo en ERROR no se le escribe");
  });
});
