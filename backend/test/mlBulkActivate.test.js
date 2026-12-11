// "Activar las que coinciden" (09/12/2026): qué entra en la lista (los packs comparan con la web dividida por
// el pack, los surtidos y los que no se pueden quedan afuera con el motivo) y que al activar se vuelve a leer
// Mercado Libre: si en el medio cambió, no se activa. Base y Mercado Libre simulados. Correr con: npm test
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
const mlBulkActivate = require("../src/services/ml/mlBulkActivate");
const mlWorker = require("../src/services/ml/mlWorker");

const T0 = Date.parse("2026-12-09T15:00:00Z");
const cfg = { enabled: true, expectedUserId: "123456789", tokenSource: "propia", webhookToken: "w".repeat(32) };
let ml;
const ctx = () => ({ cfg, fetchImpl: ml.fetch, now: () => clock.now(), sleep: null });
// Activar despierta una pasada del motor: se la espera dentro del test (si no, corre sobre la base del siguiente).
const apply = async (ids) => { const r = await mlBulkActivate.apply(ids, "Ana", ctx()); await mlWorker.kick(ctx()); return r; };

// Un vínculo sin activar: producto de la web, publicación en Mercado Libre y la última lectura del motor.
function linked(id, { web = 5, ml: mlQty = web, read = mlQty, per = 1, assorted = false, status = "OK", unlimited = false, oldVariations = false, active = false } = {}) {
  db.product.push({ id, name: `Producto ${id}`, stock: web, stockUnlimited: unlimited, active: true, hiddenByAdmin: false });
  const up = `MLAU${1000 + id}`;
  const itemId = `MLA${100000 + id}`;
  ml.addUp(up, mlQty).addItem(itemId, { up, title: `Publicación ${id}` });
  db.mlPool.push({ id, key: `UP:${up}`, userProductId: up, productId: id, variantId: null, active, status, unitsPerSale: per, assorted,
    lastRead: read == null ? null : { qty: read, sold: { [itemId]: 0 } }, lastReadAt: read == null ? null : clock.now() });
  db.mlListing.push({ id, itemId, variationId: oldVariations ? "777" : "", userProductId: up, poolId: id, title: `Publicación ${id}`, status: "active" });
}

function reset() {
  clock = { t: T0, now() { return new Date(this.t); } };
  db = { mlAccount: [], mlPool: [], mlListing: [], mlCycle: [], product: [], productVariant: [], movements: [] };
  ml = new FakeMl({ userId: cfg.expectedUserId });
  const { access, refresh } = ml.issueTokens();
  db.mlAccount.push({ id: 1, mlUserId: cfg.expectedUserId, status: "CONECTADA", mode: "ACTIVO", pauseLevel: 0,
    accessToken: seal("ml.access_token", access), refreshToken: seal("ml.refresh_token", refresh), tokenExpiresAt: new Date(T0 + 5 * 3600 * 1000) });
  mlWorker.configure({ cfg: { ...cfg, enabled: false } }); // la pasada que despierta activar no corre sola
}

describe("activar las que coinciden", () => {
  beforeEach(reset);

  test("la lista: coinciden, números distintos y las que no se pueden, con el motivo", async () => {
    linked(1, { web: 5 });                          // coincide
    linked(2, { web: 7, ml: 4 });                   // distintos
    linked(3, { web: 23, ml: 4, per: 5 });          // pack de 5: 23 en la web son 4 packs → coincide
    linked(4, { web: 20, ml: 4, per: 5 });          // pack de 5: 20 son 4 packs → coincide también
    linked(5, { web: 10, assorted: true });         // surtido: su propio botón
    linked(6, { web: 3, oldVariations: true });     // formato viejo
    linked(7, { web: 3, unlimited: true });         // ilimitado
    linked(8, { web: 3, status: "REVISAR" });       // frenado
    linked(9, { web: 3, read: null });              // sin leer todavía
    linked(10, { web: 3, active: true });           // ya comparte stock: no aparece

    const r = await mlBulkActivate.plan();
    assert.equal(r.ok, true);
    assert.equal(r.mode, "ACTIVO");
    assert.deepEqual(r.match.map((m) => [m.poolId, m.web, m.ml, m.target]), [[1, 5, 5, 5], [3, 23, 4, 4], [4, 20, 4, 4]]);
    assert.deepEqual(r.differ.map((m) => [m.poolId, m.web, m.ml]), [[2, 7, 4]]);
    const reasons = Object.fromEntries(r.skipped.map((s) => [s.poolId, s.reason]));
    assert.match(reasons[5], /Surtido/);
    assert.match(reasons[6], /colores adentro/);
    assert.match(reasons[7], /ilimitado/);
    assert.match(reasons[8], /problema/);
    assert.match(reasons[9], /Todavía no se leyó/);
    assert.ok(!r.skipped.some((s) => s.poolId === 10));
  });

  test("activa las elegidas sin tocar el stock de ninguno de los dos lados", async () => {
    linked(1, { web: 5 });
    linked(3, { web: 23, ml: 4, per: 5 });
    const r = await apply([1, 3]);
    assert.deepEqual(r, { ok: true, activated: 2, results: [{ poolId: 1, ok: true, number: 5 }, { poolId: 3, ok: true, number: 23 }] });
    assert.deepEqual(db.mlPool.map((p) => p.active), [true, true]);
    assert.deepEqual(db.product.map((p) => p.stock), [5, 23]);
    assert.deepEqual([ml.qty("MLAU1001"), ml.qty("MLAU1003")], [5, 4]);
    assert.equal(ml.puts.length, 0, "no se escribe nada en Mercado Libre");
  });

  test("si Mercado Libre cambió desde la última lectura, esa no se activa (las otras sí)", async () => {
    linked(1, { web: 5 });
    linked(2, { web: 6 });
    ml.sell("MLA100001"); // una venta después de la lectura: Mercado Libre tiene 4 y la web 5
    const r = await apply([1, 2]);
    assert.equal(r.activated, 1);
    assert.equal(r.results[0].ok, false);
    assert.match(r.results[0].error, /Ya no coinciden: Mercado Libre tiene 4 y la web 5/);
    assert.deepEqual(db.mlPool.map((p) => p.active), [false, true]);
    assert.equal(db.product[0].stock, 5, "no se tocó");
  });

  test("con números distintos no activa: hay que elegir el número a mano", async () => {
    linked(2, { web: 7, ml: 4 });
    const r = await apply([2]);
    assert.equal(r.activated, 0);
    assert.match(r.results[0].error, /Ya no coinciden/);
    assert.equal(db.mlPool[0].active, false);
  });

  test("con un número escrito a mano queda ese en los dos lados, coincidan o no", async () => {
    linked(1, { web: 5 });                  // coinciden, pero se escribe otro número (el que se contó)
    linked(2, { web: 7, ml: 4 });           // distintos: se activa con el número escrito
    linked(3, { web: 23, ml: 4, per: 5 });  // pack de 5: el número va en unidades de la web
    const r = await apply([{ poolId: 1, number: "8" }, { poolId: 2, number: 6 }, { poolId: 3, number: "10" }, { poolId: 4 }]);
    assert.deepEqual(r.results.slice(0, 3).map((x) => [x.poolId, x.ok, x.number]), [[1, true, 8], [2, true, 6], [3, true, 10]]);
    assert.deepEqual(db.product.map((p) => p.stock), [8, 6, 10]);
    assert.deepEqual(db.mlPool.map((p) => p.active), [true, true, true]);
    // El motor escribe el número en Mercado Libre cuando la publicación está quieta (el pack: 10 / 5 = 2).
    for (let i = 0; i < 3; i++) { clock.t += 30 * 1000; await mlWorker.kick(ctx()); }
    assert.deepEqual([ml.qty("MLAU1001"), ml.qty("MLAU1002"), ml.qty("MLAU1003")], [8, 6, 2]);
    const movement = db.movements.find((m) => m.productId === 1);
    assert.equal(movement.after, 8);
    assert.match(movement.note, /Vínculo con Mercado Libre activado/);
  });

  test("un número mal escrito no activa nada", async () => {
    linked(1, { web: 5 });
    for (const number of ["-1", "3.5", "100000", "abc"]) {
      const r = await mlBulkActivate.apply([{ poolId: 1, number }], "Ana", ctx());
      assert.equal(r.status, 400, number);
    }
    assert.equal(db.mlPool[0].active, false);
  });

  test("en Apagado no activa nada; pedidos inválidos", async () => {
    linked(1, { web: 5 });
    db.mlAccount[0].mode = "APAGADO";
    const r = await apply([1]);
    assert.match(r.results[0].error, /Apagado/);
    assert.equal(db.mlPool[0].active, false);
    for (const bad of [[], "1", [1, 1], [0], Array.from({ length: 16 }, (_, i) => i + 1)]) {
      assert.equal((await mlBulkActivate.apply(bad, "Ana", ctx())).status, 400, JSON.stringify(bad));
    }
  });
});
