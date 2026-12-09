// Vincular por SKU de una vez (services/ml/mlBulkLink.js): qué es una coincidencia clara y qué queda dudoso.
// Correr con: npm test
const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");

process.env.SECRETS_KEY = crypto.randomBytes(32).toString("base64");
const root = path.join(__dirname, "..");
const stub = (resolved, exportsObj) => { require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj }; };
const { makeFakePrisma } = require("./helpers/fakeMlDb");
let db;
const fake = makeFakePrisma(() => db, () => new Date("2026-12-07T15:00:00Z"));
stub(require.resolve("@prisma/client", { paths: [root] }), { PrismaClient: function FakePrismaClient() { return fake; } });
stub(require.resolve("../src/services/errorAlerts.service"), { reportError: () => {} });
const bulk = require("../src/services/ml/mlBulkLink");

let n = 0;
const pool = (id, sku, extra = {}) => {
  db.mlPool.push({ id, key: `UP:${id}`, productId: null, variantId: null, active: false, status: "OK", ...extra.pool });
  db.mlListing.push({ id: ++n, itemId: `MLA10000${id}`, variationId: "", poolId: id, title: `Publicación ${id}`, sku, status: "active", ...extra.listing });
};

describe("vincular por SKU", () => {
  beforeEach(() => {
    n = 0;
    db = { mlAccount: [], mlPool: [], mlListing: [], mlCycle: [], product: [], productVariant: [], movements: [] };
    db.product.push({ id: 1, name: "TAPA", sku: "HT-44", stock: 8 }, { id: 2, name: "CABLE", sku: "CB-1", stock: 3 }, { id: 3, name: "REMERA", sku: "RM", stock: 0 },
      { id: 4, name: "DOBLE A", sku: "DUP", stock: 1 }, { id: 5, name: "DOBLE B", sku: "dup", stock: 1 }, { id: 6, name: "YA", sku: "YA-1", stock: 1 });
    db.productVariant.push({ id: 31, productId: 3, sku: "RM-NEGRO", stock: 2, combination: [{ name: "Color", value: "Negro" }] });
  });

  test("coincidencia clara: un SKU, un producto (sin importar mayúsculas), nadie más", async () => {
    pool(1, "ht-44");
    pool(2, "RM-NEGRO"); // variante
    pool(3, "NO-ESTA");
    pool(4, null);
    const p = await bulk.plan();
    assert.deepEqual(p.matches.map((m) => [m.poolId, m.unit.productId, m.unit.variantId]), [[1, 1, null], [2, 3, 31]]);
    assert.deepEqual([p.unmatched, p.noSku, p.ambiguous.length], [1, 1, 0]);
  });

  test("dudosas: SKU repetido en la web, en dos publicaciones, producto ya vinculado, o varios SKU en la publicación", async () => {
    pool(1, "DUP");
    pool(2, "CB-1"); pool(3, "cb-1");
    pool(4, "YA-1"); db.mlPool.push({ id: 9, key: "UP:9", productId: 6, variantId: null, active: false, status: "OK" });
    pool(5, "HT-44"); db.mlListing.push({ id: 99, itemId: "MLA1000055", variationId: "2", poolId: 5, title: "Publicación 5", sku: "OTRO", status: "active" });
    const p = await bulk.plan();
    assert.equal(p.matches.length, 0);
    assert.deepEqual(p.ambiguous.map((a) => a.poolId).sort(), [1, 2, 3, 4, 5]);
    assert.match(p.ambiguous.find((a) => a.poolId === 1).reason, /2 productos/);
    assert.deepEqual(p.ambiguous.find((a) => a.poolId === 1).options.map((o) => o.productId).sort(), [4, 5], "trae los dos productos para elegir");
    assert.equal(p.ambiguous.find((a) => a.poolId === 4).options[0].linked, true);
    assert.match(p.ambiguous.find((a) => a.poolId === 4).reason, /ya está vinculado/);
  });

  test("por nombre parecido: propone hasta 3 productos libres, el más parecido primero, y no toca nada", async () => {
    db.product.push({ id: 20, name: "CARGADOR ORIGINAL DE ROKU CON ENTRADA USB", sku: "X1", stock: 4 }, { id: 21, name: "CARGADOR ROKU GENERICO", sku: "X2", stock: 1 }, { id: 22, name: "FUNDA DE SILICONA", sku: "X3", stock: 1 });
    pool(1, "cargador roku", { listing: { title: "Cargador Fuente Original Para Roku 5v 1a" } });
    pool(2, null, { listing: { title: "Mate Imperial De Calabaza" } });
    pool(3, null, { listing: { title: "Cargador Roku Pausado", status: "paused" } });
    const p = await bulk.planByTitle();
    assert.deepEqual(p.pairs.map((x) => x.poolId), [1], "solo activas con algún parecido");
    assert.equal(p.without, 1);
    assert.deepEqual(p.pairs[0].options.map((o) => o.productId), [21, 20]);
    assert.ok(p.pairs[0].options.every((o) => o.score >= 50));
    assert.equal(db.mlPool.find((x) => x.id === 1).productId, null);
    assert.equal((await bulk.planByTitle({ state: "all" })).pairs.length, 2);
  });

  test("una publicación con los colores adentro solo se propone con variantes de la web", async () => {
    db.product.push({ id: 20, name: "PARLANTE BLUETOOTH CON CARGADOR WIRELESS", sku: "PAR006", stock: 26 });
    for (const [id, color] of [[1, "Azul"], [2, "Dorado"]]) {
      pool(id, "PAR006", { listing: { itemId: "MLA810400040", variationId: String(id), title: `Parlante Bluetooth Con Cargador Wireless — Color: ${color}` } });
    }
    let p = await bulk.planByTitle();
    assert.equal(p.pairs.length, 0, "no se propone el producto sin variantes");
    assert.deepEqual(p.needVariants.map((n) => [n.poolId, n.product.productId]), [[1, 20], [2, 20]]);
    assert.match((await bulk.plan()).ambiguous[0].reason, /no tiene variantes/);
    const r = await bulk.applyPairs([{ poolId: 1, productId: 20, variantId: null }], "Ana");
    assert.equal(r.linked, 0);
    assert.match(r.failed[0].error, /variante de la web/);
    // Con las variantes creadas en la web, cada color va con la suya
    db.productVariant.push({ id: 51, productId: 20, sku: null, stock: 5, combination: [{ name: "Color", value: "Azul" }] }, { id: 52, productId: 20, sku: null, stock: 3, combination: [{ name: "Color", value: "Dorado" }] });
    p = await bulk.planByTitle();
    assert.deepEqual(p.pairs.map((x) => [x.poolId, x.options[0].variantId]).sort(), [[1, 51], [2, 52]]);
    assert.equal(p.needVariants.length, 0);
  });

  test("por nombre: vincula los pares elegidos; un producto no queda en dos publicaciones", async () => {
    db.product.push({ id: 20, name: "CARGADOR ROKU", sku: "X1", stock: 4 });
    pool(1, null, { listing: { title: "Cargador Roku Uno" } });
    pool(2, null, { listing: { title: "Cargador Roku Dos" } });
    const r = await bulk.applyPairs([{ poolId: 1, productId: 20, variantId: null }, { poolId: 2, productId: 20, variantId: null }], "Ana");
    assert.equal(r.linked, 1);
    assert.match(r.failed[0].error, /ya está vinculado/);
    assert.deepEqual([db.mlPool.find((x) => x.id === 1).productId, db.mlPool.find((x) => x.id === 2).productId], [20, null]);
    assert.equal((await bulk.applyPairs([], "Ana")).ok, false);
  });

  test("vincula solo las tildadas que siguen siendo claras, sin activar el stock compartido", async () => {
    pool(1, "HT-44"); pool(2, "CB-1"); pool(3, "NO-ESTA");
    const r = await bulk.apply([1, 3], "Ana");
    assert.equal(r.linked, 1);
    assert.equal(r.failed.length, 1);
    const p1 = db.mlPool.find((p) => p.id === 1);
    assert.deepEqual([p1.productId, p1.active, p1.linkedBy], [1, false, "Ana"]);
    assert.equal(db.mlPool.find((p) => p.id === 2).productId, null, "la que no se tildó no se toca");
    assert.equal(db.product.find((p) => p.id === 1).stock, 8, "el stock no cambia");
    assert.equal((await bulk.apply([], "Ana")).ok, false);
  });
});

describe("packs y surtidos al vincular", () => {
  const mlPools = require("../src/services/ml/mlPools");
  beforeEach(() => {
    n = 0;
    db = { mlAccount: [], mlPool: [], mlListing: [], mlCycle: [], product: [], productVariant: [], movements: [] };
    db.product.push({ id: 1, name: "CABLE", sku: "CAB", stock: 50 }, { id: 3, name: "CABLE COLORES", sku: "CABC", stock: 0 });
    db.productVariant.push({ id: 31, productId: 3, sku: "CABC-N", stock: 10, combination: [{ name: "Color", value: "Negro" }] }, { id: 32, productId: 3, sku: "CABC-G", stock: 7, combination: [{ name: "Color", value: "Gris" }] });
  });

  test("un pack de 5 se vincula con sus unidades por venta y no se puede activar", async () => {
    pool(1, null);
    const r = await mlPools.linkPool(1, { productId: 1, variantId: null, unitsPerSale: 5 }, "Ana");
    assert.equal(r.ok, true, r.error);
    assert.equal(db.mlPool[0].unitsPerSale, 5);
    const act = await mlPools.activatePool(1, { choice: "web" }, "Ana", {});
    assert.equal(act.ok, false);
    assert.match(act.error, /pack o surtido/);
    assert.equal((await mlPools.linkPool(1, { productId: 1, unitsPerSale: 0 }, "Ana")).ok, false);
    assert.equal((await mlPools.linkPool(1, { productId: 1, unitsPerSale: 2.5 }, "Ana")).ok, false);
    await mlPools.unlinkPool(1);
    assert.deepEqual([db.mlPool[0].unitsPerSale, db.mlPool[0].assorted], [1, false]);
  });

  test("surtido: va con el producto entero aunque tenga variantes", async () => {
    pool(1, null);
    assert.match((await mlPools.linkPool(1, { productId: 3, variantId: null }, "Ana")).error, /surtido/);
    const r = await mlPools.linkPool(1, { productId: 3, variantId: null, unitsPerSale: 5, assorted: true }, "Ana");
    assert.equal(r.ok, true, r.error);
    assert.deepEqual([db.mlPool[0].productId, db.mlPool[0].variantId, db.mlPool[0].assorted], [3, null, true]);
    const listed = (await mlPools.listPools())[0];
    assert.match(listed.unit.name, /surtido/);
    assert.equal(listed.unit.qty, 17, "la suma de las variantes");
    assert.equal((await mlPools.linkPool(1, { productId: 1, assorted: true }, "Ana")).ok, false, "sin variantes no es surtido");
    assert.equal((await mlPools.linkPool(1, { productId: 3, variantId: 31, assorted: true }, "Ana")).ok, false);
  });

  test("las propuestas automáticas no ofrecen el surtido", async () => {
    pool(1, "CABC", { listing: { title: "Cable Colores Pack" } });
    assert.equal((await bulk.plan()).matches.length, 0);
    const byTitle = await bulk.planByTitle();
    assert.ok(byTitle.pairs.length > 0);
    assert.ok(byTitle.pairs.every((p) => p.options.every((o) => !/surtido/.test(o.name))));
  });
});
