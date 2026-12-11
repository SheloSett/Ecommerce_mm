// «Publicar de nuevo» una publicación que Mercado Libre cerró (11/12/2026): el borrador con lo de la cerrada, y
// que la nueva salga con lo corregido, las mismas fotos elegidas y características, quede vinculada con el mismo
// producto y la cerrada se suelte. Que no se publique dos veces. Base y Mercado Libre simulados. Correr con: npm test
const { test, describe, beforeEach, afterEach } = require("node:test");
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
const mlRelist = require("../src/services/ml/mlRelist");
const mlWorker = require("../src/services/ml/mlWorker");

const T0 = Date.parse("2026-12-11T15:00:00Z");
const cfg = { enabled: true, expectedUserId: "123456789", tokenSource: "propia", webhookToken: "w".repeat(32) };
const OLD = "MLA1000077";
let ml;
const ctx = () => ({ cfg, fetchImpl: ml.fetch, now: () => clock.now(), sleep: null });

function reset({ active = true } = {}) {
  clock = { t: T0, now() { return new Date(this.t); } };
  db = { mlAccount: [], mlPool: [], mlListing: [], mlCycle: [], mlProductNote: [], product: [], productVariant: [], movements: [], siteConfig: [] };
  ml = new FakeMl({ userId: cfg.expectedUserId }).setupPublishing();
  const { access, refresh } = ml.issueTokens();
  db.mlAccount.push({ id: 1, mlUserId: cfg.expectedUserId, status: "CONECTADA", mode: "ACTIVO", pauseLevel: 0,
    accessToken: seal("ml.access_token", access), refreshToken: seal("ml.refresh_token", refresh), tokenExpiresAt: new Date(T0 + 5 * 3600 * 1000) });
  db.product.push({ id: 1, name: "CABLE 3 EN 1", sku: "CAB3EN1", stock: 4, stockUnlimited: false, active: true, hiddenByAdmin: false, images: [] });
  db.mlPool.push({ id: 1, key: "UP:MLAU1", userProductId: "MLAU1", productId: 1, variantId: null, active, status: "CERRADO", unitsPerSale: 1, assorted: false, lastError: "Ninguna publicación del pozo está activa o pausada" });
  db.mlListing.push({ id: 1, itemId: OLD, variationId: "", poolId: 1, userProductId: "MLAU1", title: "Pack X20 Cables Usb 3 En 1 Micro Sam 30 Pines", sku: "PACK_X20", status: "closed" });
  ml.addUp("MLAU1", 4).addItem(OLD, { up: "MLAU1", status: "closed", sku: "PACK_X20", title: "Pack X20 Cables Usb 3 En 1 Micro Sam 30 Pines" });
  Object.assign(ml.items.get(OLD), {
    category_id: "MLA1055", listing_type_id: "gold_special", condition: "new", price: 10000, currency_id: "ARS", buying_mode: "buy_it_now", sub_status: ["suspended"],
    pictures: [{ id: "111-MLA", secure_url: "https://http2.mlstatic.com/D_111.jpg" }, { id: "222-MLA", secure_url: "https://http2.mlstatic.com/D_222.jpg" }],
    attributes: [
      { id: "BRAND", name: "Marca", value_id: "206", value_name: "Samsung" },
      { id: "MODEL", name: "Modelo", value_id: null, value_name: "3 en 1" },
      { id: "SELLER_SKU", name: "SKU", value_id: null, value_name: "PACK_X20" },
      { id: "CONNECTORS", name: "Conectores", value_id: "1", value_name: "Micro USB", values: [{ id: "1", name: "Micro USB" }, { id: "2", name: "30 pines" }] },
      { id: "EMPTY", name: "Vacía", value_id: null, value_name: null },
    ],
    sale_terms: [{ id: "WARRANTY_TYPE", name: "Tipo de garantía", value_id: "2230280", value_name: "Garantía del vendedor" }],
    shipping: { mode: "me2", local_pick_up: true, free_shipping: false },
  });
  ml.descriptions.set(OLD, "Pack de 20 cables Samsung 3 en 1.");
}
const payload = (extra = {}) => ({ title: "Pack X20 Cables Usb 3 En 1 Micro 30 Pines", description: "Pack de 20 cables 3 en 1.", price: "10000", quantity: 4,
  pictureIds: ["222-MLA"], attributes: { BRAND: "Genérica" }, ...extra });

describe("publicar de nuevo una publicación cerrada", () => {
  beforeEach(() => reset());
  // Activar dispara una pasada del motor de fondo: que termine antes de que la prueba siguiente borre la base.
  afterEach(() => mlWorker.kick(ctx()));

  test("el borrador trae lo de la cerrada para corregir", async () => {
    const r = await mlRelist.relistDraft(1, ctx());
    assert.equal(r.ok, true, r.error);
    const d = r.draft;
    assert.deepEqual([d.itemId, d.status, d.title, d.price, d.quantity, d.sku], [OLD, "closed", "Pack X20 Cables Usb 3 En 1 Micro Sam 30 Pines", 10000, 4, "PACK_X20"]);
    assert.equal(d.description, "Pack de 20 cables Samsung 3 en 1.");
    assert.deepEqual(d.pictures.map((p) => p.id), ["111-MLA", "222-MLA"]);
    assert.deepEqual(d.attributes.find((a) => a.id === "BRAND"), { id: "BRAND", name: "Marca", value: "Samsung" });
    assert.ok(!d.attributes.some((a) => a.id === "EMPTY"), "las vacías no van");
    assert.deepEqual(d.linked, { name: "CABLE 3 EN 1", active: true, unitsPerSale: 1, assorted: false });
  });

  test("una que sigue activa o en revisión no se publica de nuevo", async () => {
    ml.items.get(OLD).status = "active";
    assert.equal((await mlRelist.relistDraft(1, ctx())).status, 409);
    ml.items.get(OLD).status = "under_review";
    const r = await mlRelist.relist(1, payload(), "Dueño", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /revisando/);
    assert.equal(ml.created.length, 0);
  });

  test("sale corregida, con las fotos elegidas y lo demás igual; queda vinculada y compartiendo stock, y la cerrada se suelta", async () => {
    const r = await mlRelist.relist(1, payload(), "Dueño", ctx());
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.warnings, []);
    assert.equal(ml.created.length, 1);
    const body = ml.created[0].body;
    assert.equal(body.family_name, "Pack X20 Cables Usb 3 En 1 Micro 30 Pines");
    assert.deepEqual([body.category_id, body.listing_type_id, body.condition, body.price, body.available_quantity], ["MLA1055", "gold_special", "new", 10000, 4]);
    assert.deepEqual(body.pictures, [{ id: "222-MLA" }]);
    const attr = (id) => body.attributes.find((a) => a.id === id);
    assert.deepEqual(attr("BRAND"), { id: "BRAND", value_name: "Genérica" }, "la marca corregida, sin el value_id de Samsung");
    assert.deepEqual(attr("SELLER_SKU"), { id: "SELLER_SKU", value_name: "PACK_X20" });
    assert.deepEqual(attr("CONNECTORS").values, [{ id: "1", name: "Micro USB" }, { id: "2", name: "30 pines" }]);
    assert.equal(attr("EMPTY"), undefined);
    assert.deepEqual(body.sale_terms, [{ id: "WARRANTY_TYPE", value_id: "2230280", value_name: "Garantía del vendedor" }]);
    assert.deepEqual(body.shipping, { local_pick_up: true, free_shipping: false });
    assert.equal(ml.descriptions.get(r.itemId), "Pack de 20 cables 3 en 1.");
    assert.deepEqual([r.linked, r.active], [true, true]);
    const fresh = db.mlListing.find((l) => l.itemId === r.itemId);
    const newPool = db.mlPool.find((p) => p.id === fresh.poolId);
    assert.deepEqual([newPool.productId, newPool.active, newPool.status], [1, true, "OK"]);
    const old = db.mlPool.find((p) => p.id === 1);
    assert.deepEqual([old.productId, old.active], [null, false], "la cerrada quedó suelta");
    // Queda anotado en la cerrada: no se publica dos veces (aunque no tenga SKU), salvo que la nueva también se cierre
    assert.ok(db.mlCycle.some((c) => c.poolId === 1 && c.kind === "REPUBLICADA" && c.result === r.itemId));
    const again = await mlRelist.relistDraft(1, ctx());
    assert.equal(again.status, 409);
    assert.match(again.error, new RegExp(`Ya se publicó de nuevo como ${r.itemId} \\(en Mercado Libre está activa\\)`));
    ml.items.get(r.itemId).status = "closed";
    assert.equal((await mlRelist.relistDraft(1, ctx())).ok, true);
  });

  test("si la cerrada no compartía stock, la nueva queda vinculada sin activar", async () => {
    reset({ active: false });
    const r = await mlRelist.relist(1, payload(), "Dueño", ctx());
    assert.deepEqual([r.ok, r.linked, r.active], [true, true, false]);
  });

  test("si ya hay otra publicación viva con el mismo SKU, no publica otra", async () => {
    ml.addUp("MLAU2", 4).addItem("MLA1000088", { up: "MLAU2", status: "active", sku: "PACK_X20" });
    const r = await mlRelist.relist(1, payload(), "Dueño", ctx());
    assert.equal(r.status, 409);
    assert.match(r.error, /MLA1000088/);
    assert.equal(ml.created.length, 0);
  });

  test("otra cerrada con el mismo SKU no molesta", async () => {
    ml.addItem("MLA1000099", { up: "MLAU1", status: "closed", sku: "PACK_X20" });
    const r = await mlRelist.relist(1, payload(), "Dueño", ctx());
    assert.equal(r.ok, true, r.error);
  });

  test("si Mercado Libre la rechaza al probarla, no se crea nada y dice por qué", async () => {
    ml.validateAnswers.push({ status: 400, body: { error: "validation_error", message: "Validation error", cause: [{ type: "error", message: "item.title.invalid" }] } });
    const r = await mlRelist.relist(1, payload(), "Dueño", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /título/);
    assert.equal(ml.created.length, 0);
  });

  test("si no se sabe si se creó, lo dice y queda anotado en la cerrada", async () => {
    ml.createAnswers.push("timeout");
    const r = await mlRelist.relist(1, payload(), "Dueño", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /No se sabe/);
    assert.match(db.mlPool[0].lastError, /no se sabe si la nueva se creó/);
    assert.equal(db.mlPool[0].productId, 1, "la cerrada sigue vinculada");
  });

  test("lo que manda el panel se controla", async () => {
    const bad = async (extra, re) => { const r = await mlRelist.relist(1, payload(extra), "Dueño", ctx()); assert.equal(r.ok, false); assert.match(r.error, re); };
    await bad({ pictureIds: ["999-OTRA"] }, /fotos de la publicación cerrada/);
    await bad({ pictureIds: [] }, /al menos una foto/);
    await bad({ title: "x".repeat(61) }, /más de 60/);
    await bad({ attributes: { BRAND: "" } }, /Falta la marca/);
    await bad({ attributes: { INVENTADA: "x" } }, /no está en la publicación/);
    await bad({ quantity: 0 }, /cantidad/);
    assert.equal(ml.created.length, 0);
  });
});
