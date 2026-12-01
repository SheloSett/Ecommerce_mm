// "En Mercado Libre y no en la página" → "Crear en la web" (01/12/2026): el borrador del producto que sale de
// una publicación y la bajada de sus fotos. Base y Mercado Libre simulados, datos inventados.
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
const mlToWeb = require("../src/services/ml/mlToWeb");
const { DEFAULTS } = require("../src/services/ml/mlRules");

const T0 = Date.parse("2026-12-01T15:00:00Z");
const cfg = { enabled: true, appId: "1234567890", clientSecret: "secreto-app", redirectUri: "https://x/y", webhookToken: "w".repeat(32), expectedUserId: "123456789", pkce: true };
let ml;
const ctx = () => ({ now: () => clock.now(), fetchImpl: ml.fetch, cfg, sleep: null, opts: DEFAULTS });

async function setup() {
  clock = { t: T0, now() { return new Date(this.t); } };
  db = { mlAccount: [], mlPool: [], mlListing: [], mlCycle: [], product: [], productVariant: [], movements: [] };
  ml = new FakeMl().setupPublishing();
  const { access, refresh } = ml.issueTokens();
  await fake.mlAccount.create({
    data: { id: 1, mlUserId: cfg.expectedUserId, status: "CONECTADA", mode: "APAGADO", accessToken: seal("ml.access_token", access), refreshToken: seal("ml.refresh_token", refresh), tokenExpiresAt: new Date(T0 + 5 * 3600e3) },
  });
}
async function mlOnly({ item = "MLA1000001", productId = null, ...extra } = {}) {
  ml.addUp("MLAU100", 7);
  ml.addItem(item, { up: "MLAU100", title: "Parlante Bluetooth Portatil 10w", sku: "PX-200" });
  Object.assign(ml.items.get(item), {
    price: 25999, currency_id: "ARS",
    pictures: [
      { id: "1", url: "http://http2.mlstatic.com/D_1-O.jpg" },
      { id: "2", secure_url: "https://http2.mlstatic.com/D_2-O.jpg" },
      { id: "3", url: "https://evil.example/x.jpg" },
    ],
    ...extra,
  });
  ml.descriptions.set(item, "IGWTStore te trae lo mejor\n¡IMPORTADORES DIRECTOS!\n\nParlante portátil.\n\nCARACTERÍSTICAS:\n- Bluetooth\n\nProducto nuevo. Hacemos facturas A y B.\n\n¿POR QUÉ COMPRARNOS?\n- Desde 2005");
  await fake.mlPool.create({ data: { id: 1, key: "UP:MLAU100", userProductId: "MLAU100", productId, active: false, status: "OK" } });
  await fake.mlListing.create({ data: { itemId: item, variationId: "", poolId: 1, userProductId: "MLAU100", title: "Parlante Bluetooth Portatil 10w", sku: "PX-200", status: "active", quantity: 7 } });
}

describe("borrador para la web", () => {
  beforeEach(setup);

  test("nombre, descripción sin membrete ni cierre, fotos de Mercado Libre en https, precio, stock y SKU", async () => {
    await mlOnly();
    const r = await mlToWeb.webDraft(1, ctx());
    assert.equal(r.ok, true, r.error);
    const d = r.draft;
    assert.equal(d.name, "PARLANTE BLUETOOTH PORTATIL 10W");
    assert.equal(d.description, "Parlante portátil.\n\nCARACTERÍSTICAS:\n- Bluetooth");
    assert.deepEqual(d.photos, ["https://http2.mlstatic.com/D_1-O.jpg", "https://http2.mlstatic.com/D_2-O.jpg"], "la de otro dominio no entra");
    assert.deepEqual([d.price, d.currency, d.qty, d.sku], [25999, "ARS", 7, "PX-200"]);
    assert.deepEqual(d.warnings, []);
  });

  test("avisa si tiene colores adentro (formato viejo) o es usado", async () => {
    await mlOnly({ condition: "used", variations: [{ id: 111, available_quantity: 3, attribute_combinations: [{ name: "Color", value_name: "Negro" }] }] });
    const r = await mlToWeb.webDraft(1, ctx());
    assert.equal(r.draft.hasVariations, true);
    assert.ok(r.draft.warnings.some((w) => /colores adentro/.test(w)));
    assert.ok(r.draft.warnings.some((w) => /usado/.test(w)));
  });

  test("una publicación ya vinculada o que no existe no se ofrece", async () => {
    await mlOnly({ productId: 5 });
    assert.match((await mlToWeb.webDraft(1, ctx())).error, /ya está vinculada/);
    assert.equal((await mlToWeb.webDraft(99, ctx())).status, 404);
    assert.equal((await mlToWeb.webDraft("x", ctx())).ok, false);
  });

  test("el membrete y el cierre se sacan aunque varíe la forma", () => {
    assert.equal(mlToWeb.webDescription("IGWTStore te trae lo mejor / ¡IMPORTADORES DIRECTOS!\nTexto\n¿POR QUÉ COMPRARNOS?\n- x"), "Texto");
    assert.equal(mlToWeb.webDescription("Solo texto"), "Solo texto");
  });
});

describe("bajar una foto de Mercado Libre", () => {
  const img = (type = "image/jpeg", size = 10) => async () => ({
    ok: true, headers: new Map([["content-type", type], ["content-length", String(size)]]), arrayBuffer: async () => new Uint8Array(size).buffer,
  });

  test("solo https de mlstatic.com (el http se pasa a https)", async () => {
    const seen = [];
    const r = await mlToWeb.mlImage("http://http2.mlstatic.com/D_1-O.jpg", { fetchImpl: async (u, o) => { seen.push([u, o.redirect]); return img()(); } });
    assert.equal(r.ok, true);
    assert.deepEqual(seen, [["https://http2.mlstatic.com/D_1-O.jpg", "error"]], "sin seguir redirecciones");
    for (const bad of ["https://evil.example/a.jpg", "https://mlstatic.com.evil.example/a.jpg", "https://user:pass@http2.mlstatic.com/a.jpg", "https://http2.mlstatic.com:8443/a.jpg", "file:///etc/passwd", null]) {
      assert.equal((await mlToWeb.mlImage(bad, { fetchImpl: img() })).ok, false, String(bad));
    }
  });

  test("lo que no es una foto o es demasiado grande no pasa", async () => {
    assert.equal((await mlToWeb.mlImage("https://http2.mlstatic.com/a.jpg", { fetchImpl: img("text/html") })).ok, false);
    assert.equal((await mlToWeb.mlImage("https://http2.mlstatic.com/a.jpg", { fetchImpl: img("image/jpeg", 9 * 1024 * 1024) })).status, 413);
  });
});
