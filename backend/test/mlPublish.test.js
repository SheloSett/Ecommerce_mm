// Tests de "Publicar en Mercado Libre": reglas de la casa, borrador (con la IA simulada), comisión y
// publicar (con Mercado Libre simulado): validar antes de crear, una publicación por variante,
// descripción, y que quede vinculada y compartiendo stock. Correr con: npm test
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

const AnthropicLib = require("@anthropic-ai/sdk");
const Anthropic = AnthropicLib.Anthropic || AnthropicLib.default || AnthropicLib;
const { seal } = require("../src/utils/secretBox");
const rules = require("../src/services/ml/mlPublishRules");
const mlPublish = require("../src/services/ml/mlPublish");
const mlWorker = require("../src/services/ml/mlWorker");

const T0 = Date.parse("2026-11-25T15:00:00Z");
const cfg = { enabled: true, expectedUserId: "123456789", tokenSource: "propia", webhookToken: "w".repeat(32) };
const IMG = (n) => `https://res.cloudinary.com/demo/image/upload/f_webp,q_80/v1/productos/foto${n}.webp`;
let ml;

function reset() {
  clock = { t: T0, now() { return new Date(this.t); } };
  db = { mlAccount: [], mlPool: [], mlListing: [], mlCycle: [], mlProductNote: [], product: [], productVariant: [], movements: [] };
  ml = new FakeMl({ userId: cfg.expectedUserId }).setupPublishing();
  const { access, refresh } = ml.issueTokens();
  db.mlAccount.push({
    id: 1, mlUserId: cfg.expectedUserId, status: "CONECTADA", mode: "OBSERVAR", pauseLevel: 0,
    accessToken: seal("ml.access_token", access), refreshToken: seal("ml.refresh_token", refresh), tokenExpiresAt: new Date(T0 + 5 * 3600 * 1000),
  });
  ml.discovery = [{ category_id: "MLA1055", category_name: "Auriculares", domain_name: "MLA-HEADPHONES" }];
  ml.categories.set("MLA1055", {
    name: "Auriculares", path: ["Electrónica", "Audio", "Auriculares"],
    attributes: [
      { id: "BRAND", name: "Marca", tags: { required: true } },
      { id: "COLOR", name: "Color", tags: { allow_variations: true } },
      { id: "LINE", name: "Línea", tags: { required: true }, values: [{ name: "LP" }, { name: "TH" }] },
      { id: "WITH_MICROPHONE", name: "Con micrófono", tags: {}, values: [{ name: "Sí" }, { name: "No" }] },
      { id: "ITEM_LENGTH", name: "Largo", tags: { read_only: true } },
    ],
  });
  mlWorker.configure({ cfg: { ...cfg, enabled: false } });
}
const ctx = (extra = {}) => ({ cfg, fetchImpl: ml.fetch, now: () => clock.now(), sleep: null, ...extra });

function product(data = {}) {
  db.product.push({
    id: 1, name: "Auriculares Bluetooth LP40", sku: "LP40", price: 25000, currency: "ARS", stock: 7, stockUnlimited: false,
    description: "<p>Auriculares <b>inalámbricos</b> con estuche.</p><ul><li>Bluetooth 5.3</li></ul>",
    images: [IMG(1), IMG(2), "/uploads/foto3.jpg"], length: 10, width: 5, height: 3, weight: 0.25,
    active: true, hiddenByAdmin: false, visibility: "AMBOS", ...data,
  });
}
function variants() {
  db.productVariant.push(
    { id: 11, productId: 1, combination: [{ name: "Color", value: "Negro" }], sku: null, stock: 4, stockUnlimited: false, active: true },
    { id: 12, productId: 1, combination: [{ name: "Color", value: "Blanco" }], sku: null, stock: 3, stockUnlimited: false, active: true },
  );
}

// Cliente de Claude simulado.
function fakeClaude(answer) {
  const calls = [];
  return {
    calls,
    beta: { messages: { create: async (req) => {
      calls.push(req);
      const r = await answer(req, calls.length);
      if (r instanceof Error) throw r;
      return { stop_reason: r.stop_reason || "end_turn", content: [{ type: "text", text: JSON.stringify(r.json) }] };
    } } },
  };
}
const AI_OK = {
  tipo_de_producto: "auriculares inalámbricos",
  titulo: "Auriculares Inalambricos Bluetooth Lenovo LP40 Con Estuche De Carga Y Microfono Incorporado",
  descripcion: "Auriculares inalámbricos con estuche.\nCARACTERÍSTICAS:\n- Bluetooth 5.3\nMedidas del paquete: 12 x 7 x 4 cm",
  marca: "Lenovo", modelo: "LP40", color: "",
  atributos: [
    { id: "LINE", valor: "LP", confirmado: true },
    { id: "WITH_MICROPHONE", valor: "sí", confirmado: true },
    { id: "COLOR", valor: "Negro", confirmado: true },
    { id: "INVENTADO", valor: "x", confirmado: true },
  ],
  dudas: ["¿Trae cable USB-C?"],
  fotos_con_problemas: [{ foto: 2, motivo: "Tiene el logo de la tienda encima" }],
};

// Lo que mandaría el panel después de revisar el borrador.
function payloadFrom(d, extra = {}) {
  return {
    category: d.category.id, title: d.title, description: d.description, price: 32999.5, variantAttribute: d.variantAttribute,
    attributes: { ...d.own, ...Object.fromEntries(d.attributes.filter((a) => a.value).map((a) => [a.id, a.value])) },
    units: d.units.filter((u) => u.include).map((u) => ({ variantId: u.variantId })),
    photos: d.photos.filter((p) => p.selected).map((p) => p.url),
    checks: { facts: true, photos: true, package: true },
    ...extra,
  };
}
async function draftOf(extra = {}) {
  const r = await mlPublish.draft(1, {}, ctx({ aiClient: fakeClaude(() => ({ json: AI_OK })), ...extra }));
  assert.equal(r.ok, true, r.error);
  return r.draft;
}

describe("reglas de la casa", () => {
  test("la categoría distingue sugerencias de listas cerradas y conserva todas las opciones cerradas", () => {
    const values = Array.from({ length: 35 }, (_, i) => ({ name: `Opción ${i + 1}` }));
    const specs = mlPublish.categoryAttributes([
      { id: "MATERIALS", value_type: "string", tags: { multivalued: true }, values },
      { id: "MOUNT_TYPE", value_type: "list", values },
      { id: "IS_CURVED", value_type: "boolean", values: [{ name: "Sí" }, { name: "No" }] },
      { id: "PIECES", value_type: "number", values: [{ name: "2" }] },
      { id: "LENGTH", value_type: "number_unit", allowed_units: [{ id: "cm" }] },
      { id: "RESTRICTED", value_type: "string", tags: { restricted_values: true }, values },
    ]);
    const byId = Object.fromEntries(specs.map((s) => [s.id, s]));
    assert.equal(byId.MATERIALS.allowCustom, true);
    assert.equal(byId.MATERIALS.multiple, true);
    assert.equal(byId.MATERIALS.values.length, 25, "solo se recortan sugerencias");
    assert.equal(byId.MOUNT_TYPE.allowCustom, false);
    assert.equal(byId.MOUNT_TYPE.values.length, 35, "todas las opciones válidas siguen disponibles");
    assert.equal(byId.IS_CURVED.allowCustom, false);
    assert.equal(byId.PIECES.allowCustom, true);
    assert.equal(byId.LENGTH.allowCustom, true);
    assert.equal(byId.RESTRICTED.allowCustom, false);
    assert.equal(byId.RESTRICTED.values.length, 35);
  });

  test("descripción con membrete y cierre; paquete con el margen; código de variante", () => {
    const d = rules.descriptionWith("Texto");
    assert.ok(d.startsWith("IGWTStore te trae lo mejor\n¡IMPORTADORES DIRECTOS!\n\nTexto\n\n"));
    assert.ok(d.includes("¿POR QUÉ COMPRARNOS?"));
    assert.deepEqual(rules.packageFromProduct({ length: 10, width: 5.25, height: 3, weight: 0.25 }), {
      SELLER_PACKAGE_LENGTH: "12 cm", SELLER_PACKAGE_WIDTH: "7.3 cm", SELLER_PACKAGE_HEIGHT: "4 cm", SELLER_PACKAGE_WEIGHT: "250 g",
    });
    assert.deepEqual(rules.packageFromProduct({ length: 0, width: -1, weight: null }), {}, "no se estima nada");
    assert.equal(rules.skuCode("Azul Marino!"), "AZULMARINO");
    assert.equal(rules.skuCode("###"), "VAR");
  });

  test("una publicación por variante, sin MAIN_COLOR y con SKU propio", () => {
    const parts = rules.listingParts({ sku: "LP40", attributes: { BRAND: "Lenovo", MAIN_COLOR: "Negro" }, units: [{ value: "Negro", qty: 2 }, { value: "Blanco", qty: 1 }] });
    assert.deepEqual(parts.map((p) => p.attributes), [
      { BRAND: "Lenovo", COLOR: "Negro", SELLER_SKU: "LP40-NEGRO" },
      { BRAND: "Lenovo", COLOR: "Blanco", SELLER_SKU: "LP40-BLANCO" },
    ]);
    const single = rules.listingParts({ sku: "LP40", attributes: { BRAND: "X" }, units: [{ value: "", qty: 3 }] });
    assert.deepEqual(single[0].attributes, { BRAND: "X", SELLER_SKU: "LP40" });
  });

  test("fotos de Cloudinary en JPG", () => {
    assert.equal(rules.jpgUrl(IMG(1)), "https://res.cloudinary.com/demo/image/upload/f_jpg,q_80/v1/productos/foto1.jpg");
    assert.equal(rules.jpgUrl("https://res.cloudinary.com/demo/image/upload/v1/a.png"), "https://res.cloudinary.com/demo/image/upload/f_jpg/v1/a.png");
    assert.equal(rules.jpgUrl("https://otro.com/a.webp"), "https://otro.com/a.webp");
  });

  test("lo que impide publicar", () => {
    const ok = {
      title: "Auriculares LP40", category: "MLA1055", price: 1000, description: rules.descriptionWith("x"),
      attributes: { BRAND: "X", MODEL: "Y", ITEM_CONDITION: "Nuevo", VALUE_ADDED_TAX: "21 %", IMPORT_DUTY: "0 %", ...rules.packageFromProduct({ length: 1, width: 1, height: 1, weight: 0.1 }) },
      units: [{ value: "", qty: 1 }], photos: ["a"], checks: { facts: true, photos: true, package: true },
    };
    assert.deepEqual(rules.publishProblems(ok), []);
    const has = (over, text) => assert.ok(rules.publishProblems({ ...ok, ...over }).some((p) => p.includes(text)), `${text}: ${rules.publishProblems({ ...ok, ...over })}`);
    has({ checks: { facts: true } }, "Falta confirmar");
    has({ title: "x".repeat(61) }, "más de 60");
    has({ description: "sin membrete" }, "membrete");
    has({ description: `${rules.descriptionWith("hola 😀")}` }, "emojis");
    has({ title: "Auriculares TecnoVip" }, "TecnoVip");
    has({ attributes: { ...ok.attributes, VALUE_ADDED_TAX: "10.5 %" } }, "IVA");
    has({ attributes: { ...ok.attributes, IMPORT_DUTY: "" } }, "impuesto interno");
    has({ attributes: { ...ok.attributes, SELLER_PACKAGE_WEIGHT: "250" } }, "peso del paquete en g");
    has({ attributes: { ...ok.attributes, BRAND: " " } }, "la marca");
    has({ photos: [] }, "al menos una foto");
    has({ photos: new Array(11).fill("a") }, "10 fotos");
    has({ units: [{ value: "", qty: 0 }] }, "stock mayor que cero");
    has({ units: [{ value: "Negro", qty: 1 }, { value: "negro", qty: 1 }] }, "repetida");
    has({ units: [] }, "No hay nada para publicar");
    has({ title: "Consola R36s", price: 100000 }, "119.990");
    has({ price: 0 }, "precio");
  });

  test("rechazos de Mercado Libre: errores, solo avisos o resultado desconocido", () => {
    const r400 = (body) => ({ ok: false, kind: "rejected", status: 400, data: body, message: "x" });
    assert.equal(rules.rejection(r400({ error: "validation_error", cause: [{ type: "warning", message: "w" }] })).warningsOnly, true);
    const e = rules.rejection(r400({ error: "validation_error", cause: [{ type: "error", message: "item.pictures.invalid" }] }));
    assert.equal(e.warningsOnly, false);
    assert.match(e.reasons[0], /^Mercado Libre no acepta alguna de las fotos\. Mercado Libre dijo: item\.pictures\.invalid/);
    assert.equal(rules.rejection({ ok: false, kind: "transient", status: 500 }), null);
    assert.equal(rules.rejection({ ok: false, kind: "rate_limit", status: 429 }), null);
  });
});

describe("borrador", () => {
  beforeEach(reset);

  test("categoría, características, título, descripción, paquete, variantes y fotos", async () => {
    product();
    variants();
    db.productVariant[1].stock = 0;
    const client = fakeClaude(() => ({ json: AI_OK }));
    const r = await mlPublish.draft(1, {}, ctx({ aiClient: client }));
    assert.equal(r.ok, true, r.error);
    const d = r.draft;
    assert.deepEqual(d.category, { id: "MLA1055", name: "Auriculares", path: "Electrónica › Audio" });
    assert.deepEqual(d.attributes.map((a) => [a.id, a.required, a.value]), [["LINE", true, "LP"], ["COLOR", false, ""], ["WITH_MICROPHONE", false, "Sí"]], "sin BRAND (propia) ni las de solo lectura; COLOR no, porque va por variante");
    assert.equal(d.own.BRAND, "Lenovo");
    assert.equal(d.own.MODEL, "LP40");
    assert.equal(d.own.SELLER_PACKAGE_LENGTH, "12 cm");
    assert.equal(d.own.SELLER_PACKAGE_WEIGHT, "250 g");
    assert.ok(d.title.length <= 60 && d.title.startsWith("Auriculares Inalambricos Bluetooth Lenovo LP40"));
    assert.ok(d.description.startsWith("IGWTStore te trae lo mejor") && d.description.includes("¿POR QUÉ COMPRARNOS?"));
    assert.ok(!d.description.includes("Medidas del paquete"), "las medidas del paquete no van en la descripción");
    assert.equal(d.variantAttribute, "COLOR");
    assert.deepEqual(d.units.map((u) => [u.variantId, u.value, u.qty, u.include]), [[11, "Negro", 4, true], [12, "Blanco", 0, false]]);
    assert.deepEqual(d.photos.map((p) => [p.url, p.selected, !!p.issue]), [
      [IMG(1), true, false], [IMG(2), false, true], ["https://igwtstore.com.ar/uploads/foto3.jpg", true, false],
    ]);
    assert.ok(d.doubts.includes("¿Trae cable USB-C?"));
    assert.equal(d.ai, true);

    const req = client.calls[0];
    assert.equal(req.model, "claude-opus-5-5");
    assert.equal(req.output_config.format.type, "json_schema");
    assert.equal(req.fallbacks, "default");
    const images = req.messages[0].content.filter((b) => b.type === "image");
    assert.deepEqual(images.map((b) => b.source), [
      { type: "url", url: rules.jpgUrl(IMG(1)) }, { type: "url", url: rules.jpgUrl(IMG(2)) }, { type: "url", url: "https://igwtstore.com.ar/uploads/foto3.jpg" },
    ]);
    const text = req.messages[0].content.at(-1).text;
    assert.ok(text.includes("Auriculares inalámbricos con estuche.") && text.includes("- Bluetooth 5.3"), "la descripción va sin HTML");
    assert.ok(text.includes("LINE | Línea | obligatoria | opciones: LP, TH"));
    assert.ok(text.includes("Negro, Blanco"), "avisa que va por variantes");
  });

  test("sin IA: borrador con lo de la página y el aviso", async () => {
    product();
    const r = await mlPublish.draft(1, {}, ctx({ aiClient: null }));
    assert.equal(r.ok, true);
    assert.equal(r.draft.ai, false);
    assert.equal(r.draft.title, "Auriculares Bluetooth LP40");
    assert.equal(r.draft.own.BRAND, "Genérica");
    assert.match(r.draft.doubts[0], /La IA no está configurada/);
    assert.deepEqual(r.draft.units.map((u) => [u.variantId, u.qty]), [[null, 7]]);
    assert.equal(r.draft.variantAttribute, "");
  });

  test("si la IA no puede bajar una foto, prueba sin fotos y lo avisa", async () => {
    product();
    const client = fakeClaude((req, n) => (n === 1 ? Object.create(Anthropic.BadRequestError.prototype) : { json: AI_OK }));
    const d = await draftOf({ aiClient: client });
    assert.equal(client.calls.length, 2);
    assert.equal(client.calls[1].messages[0].content.filter((b) => b.type === "image").length, 0);
    assert.match(d.doubts[0], /no pudo mirar las fotos/);
    assert.ok(d.photos.every((p) => p.selected), "sin mirar las fotos no se marca ninguna");
  });

  test("otra categoría elegida, producto ya vinculado, sin conexión", async () => {
    product();
    ml.categories.set("MLA9999", { name: "Otra", path: [], attributes: [] });
    const d = await draftOf();
    assert.equal(d.category.id, "MLA1055");
    const other = await mlPublish.draft(1, { categoryId: "MLA9999" }, ctx({ aiClient: null }));
    assert.equal(other.draft.category.id, "MLA9999");
    assert.equal(other.draft.categories[0].id, "MLA9999");
    assert.equal((await mlPublish.draft(1, { categoryId: "../x" }, ctx())).status, 400);

    db.mlPool.push({ id: 5, key: "UP:X", productId: 1, variantId: null, active: false, status: "OK" });
    assert.match((await mlPublish.draft(1, {}, ctx())).error, /ya está vinculado/);
    db.mlPool = [];
    db.mlAccount[0].status = "DESCONECTADA";
    assert.match((await mlPublish.draft(1, {}, ctx())).error, /no está conectado/);
  });

  test("comisión según el precio", async () => {
    const r = await mlPublish.fees("30000", "MLA1055", ctx());
    assert.deepEqual(r, { ok: true, price: 30000, fee: 5200, percent: 14, fixed: 1000, net: 24800 });
    assert.equal((await mlPublish.fees("0", "MLA1055", ctx())).ok, false);
    assert.equal((await mlPublish.fees("100", "MLA1055/../x", ctx())).ok, false);
  });
});

describe("publicar", () => {
  beforeEach(reset);
  const finish = () => mlWorker.kick(ctx());

  test("sin variantes: valida, crea, carga la descripción y queda vinculada y compartiendo stock", async () => {
    product();
    const d = await draftOf();
    const payload = payloadFrom(d);
    payload.attributes.SELLER_PACKAGE_WIDTH = "5,2 cm";
    const r = await mlPublish.publish(1, payload, "Ana", ctx());
    await finish();
    assert.equal(r.ok, true, r.error);
    assert.equal(r.error, null);
    assert.deepEqual(r.warnings, []);
    assert.equal(r.items.length, 1);
    const [item] = r.items;
    assert.deepEqual([item.linked, item.active], [true, true]);
    assert.match(item.permalink, /^https:\/\/articulo\.mercadolibre\.com\.ar\/MLA9/);

    const calls = ml.calls.map((c) => `${c.method} ${c.path.split("?")[0]}`);
    assert.ok(calls.indexOf("POST /items/validate") < calls.indexOf("POST /items"), "primero valida");
    const body = ml.created[0].body;
    assert.equal(body.family_name, d.title);
    assert.equal(body.title, undefined);
    assert.equal(body.listing_type_id, "gold_special");
    assert.equal(body.currency_id, "ARS");
    assert.equal(body.price, 32999.5);
    assert.equal(body.available_quantity, 7);
    assert.deepEqual(body.shipping, { local_pick_up: true, free_shipping: false });
    assert.deepEqual(body.pictures, [{ source: rules.jpgUrl(IMG(1)) }, { source: "https://igwtstore.com.ar/uploads/foto3.jpg" }]);
    const attrs = Object.fromEntries(body.attributes.map((a) => [a.id, a.value_name]));
    assert.equal(attrs.SELLER_SKU, "LP40");
    assert.equal(attrs.VALUE_ADDED_TAX, "21 %");
    assert.equal(attrs.SELLER_PACKAGE_HEIGHT, "4 cm");
    assert.equal(attrs.SELLER_PACKAGE_WIDTH, "6 cm");
    assert.equal(attrs.LINE, "LP");
    assert.ok(ml.descriptions.get(item.itemId).startsWith("IGWTStore te trae lo mejor"));

    const pool = db.mlPool.find((p) => p.productId === 1);
    assert.equal(pool.active, true);
    assert.equal(pool.linkedBy, "Ana");
    assert.equal(db.mlListing.find((l) => l.poolId === pool.id).itemId, item.itemId);
    const note = db.mlProductNote.find((n) => n.productId === 1);
    assert.equal(note.publishedBy, "Ana");
    assert.deepEqual(note.publishedItems, [{ itemId: item.itemId, variantId: null, value: "", at: new Date(T0).toISOString() }]);
    assert.equal(r.mode, "OBSERVAR");
    assert.equal(db.product[0].stock, 7, "el stock de la página no cambia");
  });

  test("con variantes: una publicación por color, cada una vinculada con su variante", async () => {
    product();
    variants();
    const d = await draftOf();
    const r = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    await finish();
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.items.map((i) => [i.value, i.linked, i.active]), [["Negro", true, true], ["Blanco", true, true]]);
    const attrs = ml.created.map((c) => Object.fromEntries(c.body.attributes.map((a) => [a.id, a.value_name])));
    assert.deepEqual(attrs.map((a) => [a.COLOR, a.SELLER_SKU, a.MAIN_COLOR]), [["Negro", "LP40-NEGRO", undefined], ["Blanco", "LP40-BLANCO", undefined]]);
    assert.deepEqual(ml.created.map((c) => c.body.available_quantity), [4, 3]);
    assert.deepEqual(db.mlPool.filter((p) => p.productId === 1).map((p) => p.variantId).sort(), [11, 12]);
  });

  test("lo que falta confirmar o completar frena antes de tocar Mercado Libre", async () => {
    product({ length: null });
    const d = await draftOf();
    const before = ml.calls.length;
    const r = await mlPublish.publish(1, payloadFrom(d, { checks: { facts: true } }), "Ana", ctx());
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.ok(r.problems.some((p) => p.includes("Falta confirmar")));
    assert.ok(r.problems.some((p) => p.includes("largo del paquete")));
    assert.equal(ml.calls.length, before, "no se llamó a Mercado Libre");
  });

  test("Mercado Libre rechaza una al validar: no se crea ninguna; con solo avisos sigue", async () => {
    product();
    variants();
    const d = await draftOf();
    ml.validateAnswers.push({ status: 204 }, { status: 400, body: { error: "validation_error", cause: [{ type: "error", message: "item.attributes.missing_required: GTIN" }] } });
    const r = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /«Blanco» y no se publicó nada: Falta completar una característica obligatoria/);
    assert.equal(ml.created.length, 0);

    ml.validateAnswers.push({ status: 400, body: { error: "validation_error", cause: [{ type: "warning", message: "aviso" }] } });
    const ok = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    await finish();
    assert.equal(ok.ok, true, ok.error);
    assert.equal(ml.created.length, 2);
  });

  test("si la segunda se rechaza al crear, la primera queda publicada y vinculada", async () => {
    product();
    variants();
    const d = await draftOf();
    ml.createAnswers = [null /* la primera se crea normal */, { status: 400, body: { error: "validation_error", cause: [{ type: "error", message: "item.price.invalid" }] } }];
    const r = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    await finish();
    assert.equal(r.ok, true);
    assert.match(r.error, /«Blanco»\. Quedaron publicadas 1 de 2\. Mercado Libre no acepta el precio/);
    assert.deepEqual(r.items.map((i) => [i.value, i.linked]), [["Negro", true]]);
    assert.equal(db.mlProductNote[0].publishedItems.length, 1);
  });

  test("sin respuesta al crear: no se sabe si entró y se avisa que se revise", async () => {
    product();
    const d = await draftOf();
    ml.createAnswers = ["timeout"];
    const r = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    assert.equal(r.ok, false);
    assert.match(r.error, /No se sabe si la publicación se creó.*Revisá en Mercado Libre/);
  });

  // 01/12/2026: la placa de IGWT va siempre como última foto (pedido del dueño)
  test("la placa de IGWT va al final de cada publicación (con la dirección https de la web)", async () => {
    const before = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = "https://igwtstore.com.ar/";
    try {
      product();
      const d = await draftOf();
      assert.equal(d.trustPhoto, "https://igwtstore.com.ar/ml/confianza-igwt.jpg");
      const r = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
      assert.equal(r.ok, true, r.error);
      const pics = ml.created[0].body.pictures.map((x) => x.source);
      assert.equal(pics[pics.length - 1], "https://igwtstore.com.ar/ml/confianza-igwt.jpg");
      assert.equal(pics.length, payloadFrom(d).photos.length + 1);
    } finally {
      if (before === undefined) delete process.env.FRONTEND_URL; else process.env.FRONTEND_URL = before;
    }
  });

  test("con la placa, el producto puede llevar hasta 9 fotos", () => {
    const base = { title: "X", category: "MLA1055", price: 1000, units: [{ value: null, qty: 1 }], checks: { facts: true, photos: true, package: true } };
    const fotos = (n) => Array.from({ length: n }, (_, i) => `https://x.test/${i}.jpg`);
    assert.ok(!rules.publishProblems({ ...base, photos: fotos(9) }).some((p) => /fotos/.test(p)));
    assert.ok(rules.publishProblems({ ...base, photos: fotos(10) }).some((p) => /hasta 9/.test(p)));
    assert.equal(rules.trustPhotoUrl({ FRONTEND_URL: "http://localhost:3000" }), null, "sin https no se agrega");
  });

  // Revisión del 30/11/2026: un 401 o 403 al crear es un "no" seguro, no un "no se sabe".
  test("401 al crear (token vencido en el medio): renueva una vez, reintenta y publica", async () => {
    product();
    const d = await draftOf();
    ml.createAnswers = [{ status: 401, body: { message: "invalid_token", status: 401 } }];
    const full = { ...cfg, appId: "1234567890", clientSecret: "secreto-app" };
    const r = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx({ cfg: full }));
    assert.equal(r.ok, true, r.error);
    assert.equal(ml.created.length, 1);
  });

  test("403 al crear: no se publicó, no queda como dudosa y se puede volver a publicar enseguida", async () => {
    product();
    const d = await draftOf();
    ml.createAnswers = [{ status: 403, body: { message: "forbidden", status: 403 } }];
    const first = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    assert.equal(first.ok, false);
    assert.match(first.error, /no dejó publicar.*sin permiso/);
    assert.doesNotMatch(first.error, /No se sabe/);
    const again = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    assert.equal(again.ok, true, again.error);
    assert.equal(ml.created.length, 1);
  });

  test("otra cuenta, fotos ajenas, variante ya publicada, stock ilimitado sin número", async () => {
    product();
    const d = await draftOf();
    const otherMl = { ...cfg, expectedUserId: "999999999" };
    const wrong = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx({ cfg: otherMl }));
    assert.equal(wrong.status, 403);
    assert.ok(!ml.calls.some((c) => c.path.startsWith("/items/validate")));

    const foreign = await mlPublish.publish(1, payloadFrom(d, { photos: ["https://malo.example/x.jpg"] }), "Ana", ctx());
    assert.match(foreign.error, /Solo se pueden publicar fotos del producto/);

    const ghost = await mlPublish.publish(1, payloadFrom(d, { units: [{ variantId: 99 }] }), "Ana", ctx());
    assert.equal(ghost.status, 409);

    db.product[0].stockUnlimited = true;
    const noQty = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    assert.ok(noQty.problems.some((p) => p.includes("stock mayor que cero")));
    const withQty = await mlPublish.publish(1, payloadFrom(d, { units: [{ variantId: null, qty: 5 }] }), "Ana", ctx());
    await finish();
    assert.equal(withQty.ok, true, withQty.error);
    assert.equal(ml.created[0].body.available_quantity, 5);
    assert.equal(withQty.items[0].active, false, "un producto ilimitado no comparte stock");
    assert.match(withQty.warnings[0], /ilimitado/);
  });

  test("dos clics: el segundo se rechaza y no publica de nuevo", async () => {
    product();
    const d = await draftOf();
    const [a, b] = await Promise.all([
      mlPublish.publish(1, payloadFrom(d), "Ana", ctx()),
      mlPublish.publish(1, payloadFrom(d), "Ana", ctx()),
    ]);
    await finish();
    assert.equal(a.ok, true, a.error);
    assert.equal(b.status, 409);
    assert.equal(ml.created.length, 1);
    const again = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    assert.match(again.error, /ya está vinculado/);
  });

  test("si Mercado Libre todavía no la agrupó, queda guardada sin vincular y no se vuelve a publicar", async () => {
    product();
    const d = await draftOf();
    ml.noUserProduct = true;
    const r = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    assert.equal(r.ok, true);
    assert.equal(r.items[0].linked, false);
    assert.match(r.warnings[0], /todavía no la agrupó/);
    assert.equal(db.mlPool.length, 1, "queda en la lista de publicaciones");
    assert.equal(db.mlPool[0].productId, null);

    const again = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    assert.equal(again.status, 409);
    assert.match(again.error, /ya se publicó desde acá \(MLA9\d+\) y falta vincularla/);
    assert.equal(ml.created.length, 1);
    const d2 = await draftOf();
    assert.equal(d2.units[0].include, false, "el borrador la deja sin tildar");
    assert.match(d2.doubts[0], /ya se publicó desde acá/);

    // Si la borraron en Mercado Libre y se volvieron a traer las publicaciones, se puede publicar de nuevo.
    ml.items.delete(r.items[0].itemId);
    db.mlListing[0].status = "sin_ver";
    const third = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    assert.equal(third.ok, true, third.error);
    assert.equal(ml.created.length, 2);
  });

  test("sin respuesta al crear: esa variante no se vuelve a publicar por media hora", async () => {
    product({ sku: null });
    const d = await draftOf();
    ml.createAnswers = ["timeout"];
    await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    const again = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    assert.equal(again.status, 409);
    assert.match(again.error, /no contestó cuando se publicó/);
    clock.t += 31 * 60 * 1000;
    const later = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    await finish();
    assert.equal(later.ok, true, later.error);
  });

  test("si en Mercado Libre ya hay una publicación con ese SKU sin vincular, no publica otra", async () => {
    product();
    variants();
    const d = await draftOf();
    ml.addUp("MLAU111", 4).addItem("MLA1110001", { up: "MLAU111", sku: "LP40-NEGRO" });
    const r = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    assert.equal(r.status, 409);
    assert.match(r.error, /SKU LP40-NEGRO «Negro» \(MLA1110001\)/);
    assert.equal(ml.created.length, 0);

    // Si esa publicación ya está vinculada con OTRO producto (el SKU no es único), no frena.
    db.mlPool.push({ id: 50, key: "UP:MLAU111", productId: 99, variantId: null, active: false, status: "OK" });
    db.mlListing.push({ id: 50, itemId: "MLA1110001", variationId: "", poolId: 50, title: "Otro", status: "active" });
    const ok = await mlPublish.publish(1, payloadFrom(d), "Ana", ctx());
    await finish();
    assert.equal(ok.ok, true, ok.error);

    reset();
    product();
    const d3 = await draftOf();
    ml.skuSearchFails = true;
    const down = await mlPublish.publish(1, payloadFrom(d3), "Ana", ctx());
    assert.equal(down.status, 503);
    assert.equal(ml.created.length, 0);
  });

  test("con el modo Apagado no se arma ni se publica nada", async () => {
    product();
    const d = await draftOf();
    db.mlAccount[0].mode = "APAGADO";
    assert.match((await mlPublish.draft(1, {}, ctx())).error, /modo Apagado/);
    assert.match((await mlPublish.fees("1000", "MLA1055", ctx())).error, /modo Apagado/);
    assert.match((await mlPublish.publish(1, payloadFrom(d), "Ana", ctx())).error, /modo Apagado/);
    assert.equal(ml.created.length, 0);
  });

  test("R36s por el nombre del producto aunque el título no lo diga; precio con centavos", async () => {
    product({ name: "Consola R36S Retro", sku: "R36S" });
    const d = await draftOf();
    const r = await mlPublish.publish(1, payloadFrom(d, { title: "Consola Retro Portatil", price: 50000 }), "Ana", ctx());
    assert.ok(r.problems.some((p) => p.includes("119.990")));
    assert.equal(mlPublish.parsePayload({ ...payloadFrom(d), price: 19.99 }).price, 19.99);
    assert.equal(mlPublish.parsePayload({ ...payloadFrom(d), price: "19,99" }).price, 19.99);
  });

  test("variantes todas inactivas: no hay qué publicar (y no se publica el producto suelto)", async () => {
    product();
    variants();
    db.productVariant.forEach((v) => { v.active = false; });
    assert.match((await mlPublish.draft(1, {}, ctx())).error, /ninguna activa/);
  });

  test("lo publicado en dos veces queda anotado entero", async () => {
    product();
    variants();
    const d = await draftOf();
    await mlPublish.publish(1, payloadFrom(d, { units: [{ variantId: 11 }] }), "Ana", ctx());
    await finish();
    const d2 = await draftOf();
    assert.deepEqual(d2.units.map((u) => u.variantId), [12]);
    await mlPublish.publish(1, payloadFrom(d2), "Beto", ctx());
    await finish();
    assert.deepEqual(db.mlProductNote[0].publishedItems.map((e) => e.variantId), [11, 12]);
    assert.equal(db.mlProductNote[0].publishedBy, "Beto");
  });

  test("datos raros en el pedido", () => {
    const bad = (over) => mlPublish.parsePayload({ title: "t", description: "d", category: "MLA1", price: 10, attributes: {}, units: [], photos: [], ...over });
    assert.equal(bad({}).ok, true);
    assert.equal(bad({ price: 10.123 }).ok, false);
    assert.equal(bad({ attributes: { "bad key": "x" } }).ok, false);
    assert.equal(bad({ attributes: [] }).ok, false);
    assert.equal(bad({ units: [{ variantId: "1; drop" }] }).ok, false);
    assert.equal(bad({ units: [{ variantId: 1 }, { variantId: 1 }] }).ok, false);
    assert.equal(bad({ photos: [{}] }).ok, false);
    assert.equal(bad({ title: "x\u0000" }).ok, false);
    const gtin = bad({ attributes: { EMPTY_GTIN_REASON: "7791234567890", SELLER_SKU: "otro" } });
    assert.deepEqual(gtin.attributes, { GTIN: "7791234567890" }, "los números en 'por qué no tiene' son el código; el SKU lo arma el servidor");
  });
});
