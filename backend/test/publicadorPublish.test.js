// Tests de publicar una ficha del publicador (01/12/2026), con la base y Mercado Libre simulados: los dos
// canales, lo que ya está en Mercado Libre (no se publica otra vez ahí pero sí en la web, y se avisa), lo que
// ya está en la web, y que si Mercado Libre rechaza o no contesta no se cree nada en ningún lado.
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
// El controlador de productos entero no hace falta: solo el slug.
stub(require.resolve("../src/controllers/product.controller"), { generateUniqueProductSlug: async (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-") });

const { seal } = require("../src/utils/secretBox");
const pubRules = require("../src/services/publicador/rules");
const fichas = require("../src/services/publicador/fichas");
const publisher = require("../src/services/publicador/publish");
const mlWorker = require("../src/services/ml/mlWorker");

const T0 = Date.parse("2026-12-01T15:00:00Z");
const cfg = { enabled: true, expectedUserId: "123456789", tokenSource: "propia", webhookToken: "w".repeat(32) };
const PHOTO = (n) => `https://res.cloudinary.com/demo/image/upload/v1/publicador/foto${n}.jpg`;
const FICHA = "11111111-2222-4333-8444-555555555555";
let ml;

function reset() {
  clock = { t: T0, now() { return new Date(this.t); } };
  db = { mlAccount: [], mlPool: [], mlListing: [], mlCycle: [], product: [], productVariant: [], movements: [], pubFicha: [], pubFoto: [] };
  ml = new FakeMl({ userId: cfg.expectedUserId }).setupPublishing();
  const { access, refresh } = ml.issueTokens();
  db.mlAccount.push({
    id: 1, mlUserId: cfg.expectedUserId, status: "CONECTADA", mode: "OBSERVAR", pauseLevel: 0,
    accessToken: seal("ml.access_token", access), refreshToken: seal("ml.refresh_token", refresh), tokenExpiresAt: new Date(T0 + 5 * 3600 * 1000),
  });
  ml.categories.set("MLA1055", { name: "Auriculares", path: ["Electrónica", "Audio"], attributes: [{ id: "BRAND", name: "Marca", tags: { required: true } }, { id: "COLOR", name: "Color", tags: { allow_variations: true } }] });
  mlWorker.configure({ cfg: { ...cfg, enabled: false } });
}
const ctx = () => ({ cfg, fetchImpl: ml.fetch, now: () => clock.now(), sleep: null });

// Una ficha completa (sin nada que le falte), con 3 fotos.
function ficha(extra = {}) {
  const data = {
    ...pubRules.defaultData("AUR1"),
    title: "Auriculares Bluetooth Lp40 Con Estuche",
    category: "MLA1055",
    price: 30000,
    stock: 5,
    facts_verified: true, photos_verified: true, package_verified: true, stock_verified: true,
    web: { cost: 10000, price: 25000, wholesalePrice: 20000, visibility: "AMBOS", categoryId: null, active: true },
    ...extra,
  };
  data.attributes = { ...data.attributes, SELLER_PACKAGE_LENGTH: "12 cm", SELLER_PACKAGE_WIDTH: "8 cm", SELLER_PACKAGE_HEIGHT: "5 cm", SELLER_PACKAGE_WEIGHT: "300 g", ...(extra.attributes || {}) };
  db.pubFicha.push({ id: FICHA, sku: "AUR1", data, version: 3, state: "draft", result: null, productId: null, createdAt: new Date(T0), updatedAt: new Date(T0) });
  for (const n of [1, 2, 3]) db.pubFoto.push({ id: `foto-${n}`, fichaId: FICHA, url: PHOTO(n), digest: `d${n}`, position: n - 1, createdAt: new Date(T0) });
  assert.deepEqual(pubRules.publishProblems(data, db.pubFoto.map((p) => ({ id: p.id }))), [], "la ficha de prueba está completa");
}
const row = () => db.pubFicha[0];
const publish = () => publisher.publish(FICHA, { version: row().version }, "Ana", ctx());

describe("publicar una ficha", () => {
  beforeEach(reset);

  test("el proveedor se guarda en el borrador y el producto, y no se envía a Mercado Libre", async () => {
    ficha();
    await fake.supplier.create({ data: { id: 12, name: "Importador de cámaras" } });
    const data = { ...row().data, web: { ...row().data.web, supplierId: "12" } };
    await fichas.save(FICHA, { data, version: row().version }, "Ana");
    assert.equal((await fichas.get(FICHA)).data.web.supplierId, 12);
    assert.equal((await publisher.preview(FICHA, ctx())).web.supplier.name, "Importador de cámaras");
    const result = await publish();
    assert.equal(result.ok, true, result.message);
    assert.equal(db.product[0].supplierId, 12);
    assert.doesNotMatch(JSON.stringify(ml.created[0].body), /supplier|proveedor|Importador de cámaras/i);
  });

  test("el producto de la web queda en todas las categorías elegidas (y una ficha vieja, en la suya)", async () => {
    ficha();
    await fichas.save(FICHA, { data: { ...row().data, web: { ...row().data.web, categoryIds: [4, 9] } }, version: row().version }, "Ana");
    assert.deepEqual((await fichas.get(FICHA)).data.web.categoryIds, [4, 9]);
    const result = await publish();
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(db.product[0].categories, { connect: [{ id: 4 }, { id: 9 }] });

    reset();
    ficha();
    row().data.web.categoryId = 6; // guardada antes del cambio, sin pasar por save
    delete row().data.web.categoryIds;
    const old = await publish();
    assert.equal(old.ok, true, old.message);
    assert.deepEqual(db.product[0].categories, { connect: [{ id: 6 }] });
  });

  test("puede quitar el proveedor del borrador y publicar sin proveedor", async () => {
    ficha();
    row().data.web.supplierId = 12;
    await fichas.save(FICHA, { data: { ...row().data, web: { ...row().data.web, supplierId: null } }, version: row().version }, "Ana");
    assert.equal((await fichas.get(FICHA)).data.web.supplierId, null);
    const result = await publish();
    assert.equal(result.ok, true, result.message);
    assert.equal(db.product[0].supplierId, null);
  });

  test("rechaza un proveedor inexistente al guardar y uno eliminado antes de publicar", async () => {
    ficha();
    const data = { ...row().data, web: { ...row().data.web, supplierId: 12 } };
    await assert.rejects(fichas.save(FICHA, { data, version: row().version }, "Ana"), /proveedor elegido ya no está disponible/);
    await fake.supplier.create({ data: { id: 12, name: "Proveedor temporal" } });
    await fichas.save(FICHA, { data, version: row().version }, "Ana");
    await fake.supplier.deleteMany({ where: { id: 12 } });
    await assert.rejects(publish(), /proveedor elegido ya no está disponible/);
    assert.equal(row().state, "draft");
    assert.equal(db.product.length, 0);
    assert.equal(ml.created.length, 0);
  });

  test("asigna el proveedor elegido al producto existente sin duplicarlo", async () => {
    ficha({ channels: { ml: false, web: true } });
    await fake.supplier.create({ data: { id: 12, name: "Proveedor nuevo" } });
    db.product.push({ id: 51, sku: "AUR1", name: "Ya cargado", supplierId: 8, stock: 5, price: 1234 });
    row().data.web.supplierId = 12;
    const result = await publish();
    assert.equal(result.ok, true, result.message);
    assert.equal(db.product.length, 1);
    assert.equal(db.product[0].supplierId, 12);
    assert.equal(db.product[0].price, 1234);
  });

  test("sin selección conserva el proveedor de un producto existente", async () => {
    ficha({ channels: { ml: false, web: true } });
    db.product.push({ id: 51, sku: "AUR1", name: "Ya cargado", supplierId: 8, stock: 5 });
    const result = await publish();
    assert.equal(result.ok, true, result.message);
    assert.equal(db.product[0].supplierId, 8);
  });

  test("si publica solo en ML, no usa un proveedor guardado para la web", async () => {
    ficha({ channels: { ml: true, web: false } });
    row().data.web.supplierId = 12;
    const result = await publish();
    assert.equal(result.ok, true, result.message);
    assert.equal(db.product.length, 0);
    assert.doesNotMatch(JSON.stringify(ml.created[0].body), /supplier/i);
  });

  test("en los dos canales: crea el producto de la web y la publicación, vinculadas y compartiendo stock", async () => {
    ficha();
    const r = await publish();
    await mlWorker.kick(ctx());
    assert.equal(r.ok, true, r.message);
    assert.equal(r.message, "Publicado en Mercado Libre y en la web.");
    assert.equal(ml.created.length, 1);
    assert.equal(ml.created[0].body.attributes.find((a) => a.id === "SELLER_SKU").value_name, "AUR1");
    assert.equal(db.product.length, 1);
    assert.equal(db.product[0].sku, "AUR1");
    assert.equal(db.product[0].stock, 5);
    assert.deepEqual([r.items[0].linked, r.items[0].active], [true, true]);
    assert.equal(row().state, "published");
    assert.equal(row().productId, db.product[0].id);
  });

  test("ya está en Mercado Libre con ese SKU: no la publica otra vez ahí, sí en la web, y avisa", async () => {
    ficha();
    ml.addItem("MLA1000077", { up: "MLAU77", sku: "AUR1" });
    const r = await publish();
    assert.equal(r.ok, true, r.message);
    assert.equal(ml.created.length, 0, "no se creó otra publicación");
    assert.equal(db.product.length, 1, "sí se creó en la web");
    assert.deepEqual(r.alreadyInMl, [{ value: "", sku: "AUR1", itemIds: ["MLA1000077"] }]);
    assert.ok(r.warnings.some((w) => /^Ya estaba en Mercado Libre con el SKU AUR1 \(MLA1000077\).*vinculala/.test(w)), r.warnings.join(" | "));
    assert.match(r.message, /^Publicado en la web\. Ya estaba en Mercado Libre/);
    assert.equal(row().state, "published");
  });

  test("ya está en Mercado Libre y no se eligió la web: no hace nada", async () => {
    ficha({ channels: { ml: true, web: false } });
    ml.addItem("MLA1000077", { up: "MLAU77", sku: "AUR1" });
    await assert.rejects(publish(), (err) => err.status === 409 && /Ya está publicado en Mercado Libre \(MLA1000077\)/.test(err.message));
    assert.equal(ml.created.length, 0);
    assert.equal(db.product.length, 0);
    assert.equal(row().state, "draft");
  });

  test("con variantes, si un color ya está en Mercado Libre, publica solo los otros y la web con todos", async () => {
    ficha({ stock: 0, variants: [{ value: "Negro", stock: 2, price: 0, photos: ["foto-1"] }, { value: "Blanco", stock: 3, price: 0, photos: ["foto-2"] }], variant_attribute: "COLOR" });
    ml.addItem("MLA1000088", { up: "MLAU888", sku: "AUR1-NEGRO" });
    ml.familyProducts.set("MLAU888", { id: "MLAU888", family_id: 123456, user_id: ml.userId, attributes: [{ id: "COLOR", values: [{ name: "Negro" }] }] });
    const r = await publish();
    await mlWorker.kick(ctx());
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(ml.created.map((c) => ml.items.get(c.id).sku), ["AUR1-BLANCO"]);
    assert.equal(r.familyPermalink, "https://www.mercadolibre.com.ar/up/MLAU888");
    assert.deepEqual(db.productVariant.map((v) => [v.sku, v.stock]), [["AUR1-NEGRO", 2], ["AUR1-BLANCO", 3]]);
    assert.deepEqual(r.items.map((i) => [i.value, i.linked]), [["Blanco", true]]);
    assert.match(r.message, /Una parte ya estaba en Mercado Libre/);
  });

  test("cuatro colores comparten una ficha con fotos, precio, SKU y stock por variante", async () => {
    const colors = ["Rojo", "Negro", "Blanco", "Azul"];
    ficha({ channels: { ml: true, web: false } });
    db.pubFoto.push({ ...db.pubFoto[0], id: "foto-4", position: 3, url: PHOTO(4) });
    row().data.variants = colors.map((value, i) => ({ value, stock: i + 1, price: 30000 + i, photos: ["foto-" + (i + 1)] }));
    const r = await publish();
    assert.equal(r.ok, true, r.message);
    assert.equal(ml.calls.filter((c) => c.method === "POST" && c.path === "/items").length, 4);
    assert.equal(ml.calls.filter((c) => c.method === "POST" && c.path === "/user-products-families/123456/user-products").length, 3);
    for (const [i, entry] of r.items.entries()) {
      const item = ml.items.get(entry.itemId);
      assert.equal(item.sku, "AUR1-" + colors[i].toUpperCase());
      assert.equal(ml.qty(item.user_product_id), i + 1);
      assert.equal(ml.created[i].body.price, 30000 + i);
    }
    assert.equal((await publisher.publishedFamily(FICHA, ctx())).permalink, r.familyPermalink);
    const lastUp = ml.items.get(r.items[3].itemId).user_product_id;
    ml.familyProducts.get(lastUp).family_id = 555;
    await assert.rejects(publisher.publishedFamily(FICHA, ctx()), /Azul.*misma ficha/);
  });

  test("si ML asocia el segundo color a otro UP, registra el ítem y detiene los siguientes", async () => {
    ficha({ channels: { ml: true, web: false }, variants: [
      { value: "Rojo", stock: 1, photos: ["foto-1"] }, { value: "Negro", stock: 2, photos: ["foto-2"] },
      { value: "Azul", stock: 3, photos: ["foto-3"] },
    ] });
    ml.createAnswers = [null, { status: 201, body: { id: "MLA1000099", user_product_id: "MLAU999", seller_id: cfg.expectedUserId, available_quantity: 2 } }];
    const r = await publish();
    assert.equal(r.ok, false);
    assert.equal(r.state, "partial");
    assert.equal(r.items[1].itemId, "MLA1000099");
    assert.equal(r.items[1].linked, false);
    assert.match(r.message, /Revisá el vínculo.*Negro/);
    assert.equal(ml.calls.filter((c) => c.method === "POST" && c.path === "/items").length, 2);
    assert.equal(r.familyVariants.length, 1);
  });

  test("un timeout al crear la oferta de una variante no se reintenta y conserva el UP para revisión", async () => {
    ficha({ channels: { ml: true, web: false }, variants: [
      { value: "Rojo", stock: 1, photos: ["foto-1"] }, { value: "Negro", stock: 2, photos: ["foto-2"] },
    ] });
    ml.createAnswers = [null, "timeout"];
    const r = await publish();
    assert.equal(r.ok, false);
    assert.equal(r.state, "partial");
    assert.equal(r.items.length, 1);
    assert.equal(r.familyVariants[0].value, "Negro");
    assert.match(r.message, /no se sabe si llegó a crearse/);
    assert.equal(ml.calls.filter((c) => c.method === "POST" && c.path === "/items").length, 2);
  });

  test("si ML no confirma la familia inicial, conserva el primer ítem y detiene los demás", async () => {
    ficha({ variants: [{ value: "Rojo", stock: 1, photos: ["foto-1"] }, { value: "Negro", stock: 1, photos: ["foto-2"] }] });
    ml.noUserProduct = true;
    const r = await publish();
    assert.equal(r.ok, false);
    assert.equal(r.state, "partial");
    assert.equal(ml.created.length, 1);
    assert.equal(r.familyPermalink, undefined);
    assert.match(r.message, /Mercado Libre todavía no confirmó/);
  });

  test("una categoría sin COLOR publica colores custom y conserva las medidas de la familia", async () => {
    ml.categories.set("MLA416791", { name: "Tornillos", attributes: [
      { id: "BRAND", name: "Marca", hierarchy: "PARENT_PK" },
      { id: "LENGTH", name: "Largo", hierarchy: "CHILD_PK", value_type: "number_unit", default_unit: "cm" },
    ] });
    ml.familyDefinition = { child_attributes_ids: ["LENGTH"], custom_attributes_names: ["Color del accesorio"] };
    ficha({ category: "MLA416791", variants: [
      { value: "Violeta", stock: 7, photos: ["foto-1"] }, { value: "Verde", stock: 6, photos: ["foto-2"] },
    ] });
    row().data.attributes.LENGTH = "7.5 cm";
    const r = await publish();
    assert.equal(r.ok, true, r.message);
    const initial = ml.created[0].body.attributes;
    assert.equal(initial.some((a) => a.id === "COLOR"), false);
    assert.deepEqual(initial.find((a) => a.name === "Color del accesorio"), { name: "Color del accesorio", value_name: "Violeta" });
    const added = JSON.parse(ml.calls.find((c) => c.method === "POST" && c.path.endsWith("/123456/user-products")).body);
    assert.deepEqual(added.attributes, [
      { id: "LENGTH", values: [{ id: null, name: "7.5 cm" }] },
      { name: "Color del accesorio", values: [{ id: null, name: "Verde" }] },
    ]);
    assert.deepEqual(r.items.map((i) => i.linked), [true, true]);
    assert.equal(new Set(r.items.map((i) => ml.items.get(i.itemId).user_product_id)).size, 2);
    assert.deepEqual(r.items.map((i) => ml.qty(ml.items.get(i.itemId).user_product_id)), [7, 6]);
    assert.equal(ml.calls.some((c) => c.method === "POST" && /^\/user-products\/MLAU\d+\/items$/.test(c.path)), false);
    const offer = ml.created[1].body;
    assert.deepEqual(offer.shipping, { local_pick_up: true, free_shipping: false });
    assert.equal(offer.available_quantity, 6);
    for (const id of ["VALUE_ADDED_TAX", "IMPORT_DUTY", "SELLER_PACKAGE_HEIGHT", "SELLER_PACKAGE_LENGTH", "SELLER_PACKAGE_WIDTH", "SELLER_PACKAGE_WEIGHT", "SELLER_SKU"]) {
      assert.ok(offer.attributes.some((a) => a.id === id && a.value_name), `incluye ${id} al crear`);
    }
    assert.equal(ml.items.get(r.items[1].itemId).user_product_id, r.familyVariants[0].userProductId);
    assert.ok(offer.pictures.every((p) => p.id && !p.source));
    assert.equal((await publisher.publishedFamily(FICHA, ctx())).permalink, r.familyPermalink);
  });

  test("reutiliza la variante custom existente y conserva otros atributos custom de la familia", async () => {
    ml.categories.set("MLA416792", { name: "Accesorios", attributes: [] });
    ml.familyDefinition = { child_attributes_ids: ["LENGTH", "SALE_FORMAT"], custom_attributes_names: ["Color del accesorio", "Terminación"] };
    ficha({ category: "MLA416792", variants: [
      { value: "Violeta", stock: 7, photos: ["foto-1"] }, { value: "Verde", stock: 7, photos: ["foto-2"] },
    ] });
    row().data.attributes.SALE_FORMAT = "Unidad";
    ml.addItem("MLA1000088", { up: "MLAU888", sku: "AUR1-VIOLETA" });
    ml.familyProducts.set("MLAU888", { id: "MLAU888", family_id: 123456, user_id: ml.userId, attributes: [
      { id: "COLOR", values: [{ name: "Violeta" }] },
      { id: null, name: "Color del accesorio", values: [{ name: "Violeta" }] },
      { id: "LENGTH", values: [{ name: "7.5 cm", struct: { number: 7.5, unit: "cm" } }] },
      { id: "SALE_FORMAT", values: [{ id: "1359391", name: "Unidad" }] },
      { id: null, name: "Terminación", values: [{ name: "Mate" }] },
    ] });
    const r = await publish();
    assert.equal(r.ok, true, r.message);
    assert.equal(ml.created.length, 1);
    assert.equal(r.familyPermalink, "https://www.mercadolibre.com.ar/up/MLAU888");
    const added = JSON.parse(ml.calls.find((c) => c.method === "POST" && c.path.endsWith("/123456/user-products")).body);
    assert.deepEqual(added.attributes, [
      { id: "LENGTH", values: [{ id: null, name: "7.5 cm" }] },
      { id: "SALE_FORMAT", values: [{ id: "1359391", name: "Unidad" }] },
      { name: "Color del accesorio", values: [{ id: null, name: "Verde" }] },
      { name: "Terminación", values: [{ id: null, name: "Mate" }] },
    ]);
    assert.deepEqual(ml.created[0].body.attributes.find((a) => a.id === "SALE_FORMAT").values, [{ id: "1359391", name: "Unidad" }]);
    ml.familyProducts.get("MLAU888").attributes.find((a) => a.name === "Color del accesorio").values = [{ name: "Azul" }];
    await assert.rejects(publisher.publishedFamily(FICHA, ctx()), /Violeta.*misma ficha/);
  });

  test("una familia existente sin eje custom se detiene antes de crear la web o más publicaciones", async () => {
    ml.categories.set("MLA416793", { name: "Accesorios", attributes: [] });
    ml.familyDefinition = { child_attributes_ids: ["LENGTH"], custom_attributes_names: [] };
    ficha({ category: "MLA416793", variants: [
      { value: "Violeta", stock: 7, photos: ["foto-1"] }, { value: "Verde", stock: 7, photos: ["foto-2"] },
    ] });
    ml.addItem("MLA1000088", { up: "MLAU888", sku: "AUR1-VIOLETA" });
    ml.familyProducts.set("MLAU888", { id: "MLAU888", family_id: 123456, user_id: ml.userId, attributes: [{ id: "COLOR", values: [{ name: "Violeta" }] }] });
    await assert.rejects(publish(), /todavía no tiene.*Color.*configurado/);
    assert.equal(ml.created.length, 0);
    assert.equal(db.product.length, 0);
    assert.equal(row().state, "draft");
  });

  test("un eje padre oculto entre muchos atributos no se convierte en custom ni crea productos", async () => {
    ml.categories.set("MLA416794", { name: "Otra categoría", attributes: [
      ...Array.from({ length: 40 }, (_, i) => ({ id: "ATTR_" + i, name: "Dato " + i, value_type: "string" })),
      { id: "COLOR", name: "Color", hierarchy: "PARENT_PK", tags: { hidden: true } },
    ] });
    ficha({ category: "MLA416794", variants: [
      { value: "Violeta", stock: 7, photos: ["foto-1"] }, { value: "Verde", stock: 7, photos: ["foto-2"] },
    ] });
    await assert.rejects(publish(), /Color.*no permite separar variantes/);
    assert.equal(ml.created.length, 0);
    assert.equal(db.product.length, 0);
  });

  test("valida y publica las medidas de un borrador con las unidades de su categoría", async () => {
    const medida = (id, units, unit) => ({ id, value_type: "number_unit", allowed_units: units.map((id) => ({ id })), default_unit: unit });
    ml.categories.set("MLA6070", { name: "Soportes", attributes: [
      medida("HEIGHT", ["mm", "cm"], "mm"), medida("DIAMETER", ["mm", "cm"], "mm"), medida("LENGTH", ["mm", "cm"]),
      medida("ROTATION_ANGLE", ["°"]), medida("MAX_SUPPORTED_WEIGHT", ["g", "kg"], "kg"),
      { id: "PIECES", value_type: "number" },
    ] });
    ficha({ category: "MLA6070" });
    Object.assign(row().data.attributes, { HEIGHT: "6", DIAMETER: "7,5", LENGTH: "8 mm", ROTATION_ANGLE: "180", MAX_SUPPORTED_WEIGHT: "5", PIECES: "10", IMPORT_DUTY: "0" });
    const result = await publish();
    assert.equal(result.ok, true, result.message);
    const validation = JSON.parse(ml.calls.find((c) => c.path === "/items/validate").body);
    for (const body of [validation, ml.created[0].body]) {
      const attrs = Object.fromEntries(body.attributes.map((a) => [a.id, a.value_name]));
      assert.deepEqual([attrs.HEIGHT, attrs.DIAMETER, attrs.LENGTH, attrs.ROTATION_ANGLE, attrs.MAX_SUPPORTED_WEIGHT, attrs.PIECES, attrs.IMPORT_DUTY],
        ["6 cm", "7.5 mm", "8 mm", "180 °", "5 kg", "10", "0 %"]);
    }
  });

  test("guarda, recarga, valida y publica valores propios múltiples y omite opcionales vacíos", async () => {
    ml.categories.set("MLA6080", { name: "Soportes", attributes: [
      { id: "MATERIALS", value_type: "string", tags: { multivalued: true }, values: [{ name: "Aluminio" }, { name: "Acero inoxidable" }] },
      { id: "RECOMMENDED_USES", value_type: "string", tags: { multivalued: true }, values: [{ name: "Manubrio" }, { name: "Mesa" }] },
      { id: "ACCESSORIES", value_type: "string", tags: { multivalued: true }, values: [{ name: "Tornillos" }, { name: "Tuercas" }] },
    ] });
    ficha({ category: "MLA6080" });
    const data = { ...row().data, attributes: { ...row().data.attributes,
      MATERIALS: "Plástico; Aluminio", RECOMMENDED_USES: "Tabla de surf; Kayak", ACCESSORIES: "",
    } };
    await fichas.save(FICHA, { data, version: row().version }, "Ana");
    const saved = await fichas.get(FICHA);
    assert.equal(saved.data.attributes.MATERIALS, "Plástico; Aluminio");
    assert.equal(saved.data.attributes.RECOMMENDED_USES, "Tabla de surf; Kayak");
    assert.equal(saved.data.attributes.ACCESSORIES, undefined);
    const result = await publish();
    assert.equal(result.ok, true, result.message);
    const validation = JSON.parse(ml.calls.find((c) => c.path === "/items/validate").body);
    for (const body of [validation, ml.created[0].body]) {
      assert.deepEqual(body.attributes.find((a) => a.id === "MATERIALS"), { id: "MATERIALS", values: [{ name: "Plástico" }, { name: "Aluminio" }] });
      assert.deepEqual(body.attributes.find((a) => a.id === "RECOMMENDED_USES"), { id: "RECOMMENDED_USES", values: [{ name: "Tabla de surf" }, { name: "Kayak" }] });
      assert.equal(body.attributes.some((a) => a.id === "ACCESSORIES"), false);
    }
  });

  test("paquete decimal: valida y publica enteros en ML y conserva la medida de la web", async () => {
    ficha();
    Object.assign(row().data.attributes, { SELLER_PACKAGE_HEIGHT: "3,5 cm", SELLER_PACKAGE_LENGTH: "8.5 cm", SELLER_PACKAGE_WIDTH: "5 cm", SELLER_PACKAGE_WEIGHT: "107,1 g", HEIGHT: "3.5 cm" });
    const result = await publish();
    assert.equal(result.ok, true, result.message);
    const validated = JSON.parse(ml.calls.find((c) => c.path === "/items/validate").body);
    for (const body of [validated, ml.created[0].body]) {
      const attrs = Object.fromEntries(body.attributes.map((a) => [a.id, a.value_name]));
      assert.deepEqual([attrs.SELLER_PACKAGE_HEIGHT, attrs.SELLER_PACKAGE_LENGTH, attrs.SELLER_PACKAGE_WIDTH, attrs.SELLER_PACKAGE_WEIGHT, attrs.HEIGHT],
        ["4 cm", "9 cm", "5 cm", "108 g", "3.5 cm"]);
    }
    assert.equal(db.product[0].height, 3.5);
    assert.equal(db.product[0].length, 8.5);
    assert.equal(db.product[0].weight, 107.1 / 1000);
  });

  test("HT-44: el peso de envío usa los 39 g embalados y la característica del producto conserva sus 23 g", async () => {
    ficha();
    Object.assign(row().data.attributes, { WEIGHT: "23 g", SELLER_PACKAGE_WEIGHT: "39 g" });
    const result = await publish();
    assert.equal(result.ok, true, result.message);
    assert.equal(db.product[0].weight, 0.039);
    const attrs = Object.fromEntries(ml.created[0].body.attributes.map((a) => [a.id, a.value_name]));
    assert.equal(attrs.SELLER_PACKAGE_WEIGHT, "39 g");
    assert.equal(attrs.WEIGHT, "23 g");
  });

  test("si no se puede consultar si ya está en Mercado Libre, no publica nada en ningún lado", async () => {
    ficha();
    ml.skuSearchFails = true;
    await assert.rejects(publish(), (err) => err.status === 503);
    assert.equal(ml.created.length, 0);
    assert.equal(db.product.length, 0);
    assert.equal(row().state, "draft");
  });

  test("el rechazo de Ancho, Altura y Largo conserva las tres casillas en el error", async () => {
    const labels = { WIDTH: "Ancho", HEIGHT: "Altura", LENGTH: "Largo" };
    ml.categories.set("MLA6060", { name: "Fundas", path: ["Fundas"], attributes: Object.entries(labels).map(([id, name]) => ({ id, name, value_type: "number_unit", allowed_units: [{ id: "cm" }] })) });
    ficha({ category: "MLA6060" });
    Object.assign(row().data.attributes, { WIDTH: "7", HEIGHT: "6", LENGTH: "8" });
    ml.validateAnswers.push({ status: 400, body: { error: "validation_error", cause: Object.values(labels).map((name) => ({
      type: "error", message: `El valor que ingresaste en "${name}" es incorrecto.`,
    })) } });
    await assert.rejects(publish(), (err) => {
      assert.deepEqual(Object.keys(err.fieldErrors).sort(), Object.keys(labels).sort());
      return true;
    });
  });

  test("Mercado Libre rechaza al validar: no se crea nada, tampoco en la web", async () => {
    ficha();
    ml.validateAnswers.push({ status: 400, body: { error: "validation_error", cause: [{ type: "error", message: "item.attributes.missing_required: GTIN" }] } });
    await assert.rejects(publish(), (err) => /Mercado Libre rechazó la publicación y no se publicó nada/.test(err.message));
    assert.equal(ml.created.length, 0);
    assert.equal(db.product.length, 0);
    assert.equal(row().state, "draft");
  });

  // 15/12/2026, el adaptador Kingston: /items/validate aceptó, al crear Mercado Libre rechazó «Tamaños de disco
  // recomendados», la web ya estaba creada y la ficha quedó bloqueada sin forma de corregir el dato.
  test("ML rechaza al crear: se vuelve a abrir, se corrige y se publica con el mismo producto de la web", async () => {
    ficha();
    ml.createAnswers.push({ status: 400, body: { error: "validation_error", cause: [{ type: "error", message: 'El valor que ingresaste en "Tamaños de disco recomendados" es incorrecto.' }] } });
    const r = await publish();
    assert.deepEqual([r.ok, r.state, r.items.length, db.product.length], [false, "partial", 0, 1]);
    assert.match(r.message, /No se publicó nada en Mercado Libre.*Tamaños de disco recomendados/);
    await assert.rejects(publish(), (err) => err.status === 409, "bloqueada hasta volver a abrirla");
    await assert.rejects(publisher.reopen(FICHA, { version: row().version - 1 }, "Ana"), (err) => err.status === 409);
    const out = await publisher.reopen(FICHA, { version: row().version }, "Ana");
    assert.equal(out.ficha.state, "draft");
    assert.equal(row().state, "draft");
    await assert.rejects(publisher.reopen(FICHA, { version: row().version }, "Ana"), (err) => err.status === 409, "ya está abierta");
    assert.equal((await publisher.preview(FICHA, ctx())).web.existing.id, row().productId, "avisa que usa el producto que ya se creó");
    const again = await publish();
    assert.equal(again.ok, true, again.message);
    assert.deepEqual([again.state, db.product.length, ml.created.length, again.productId], ["published", 1, 1, db.product[0].id]);
  });

  test("no se vuelve a abrir si quedó algo en Mercado Libre o no se sabe si se creó", async () => {
    ficha();
    Object.assign(row(), { state: "partial", result: { items: [{ itemId: "MLA900000001" }] } });
    await assert.rejects(publisher.reopen(FICHA, { version: row().version }, "Ana"), /Ya quedó algo publicado/);
    Object.assign(row(), { state: "uncertain", result: { items: [] } });
    await assert.rejects(publisher.reopen(FICHA, { version: row().version }, "Ana"), /No se sabe si se creó/);
    assert.equal(row().state, "uncertain");
  });

  test("si se recupera la validación después de un 503, crea una sola publicación", async () => {
    ficha();
    ml.validateAnswers.push({ status: 503, body: { message: "unavailable" } });
    const result = await publish();
    assert.equal(result.ok, true);
    assert.equal(ml.calls.filter((c) => c.path === "/items/validate").length, 2);
    assert.equal(ml.created.length, 1);
    assert.equal(db.product.length, 1);
  });

  for (const [status, detail, attempts] of [
    [503, /HTTP 503.*servicio ocupado/, 2],
    [403, /HTTP 403.*permisos/, 1],
    [429, /HTTP 429.*1 minuto/, 1],
  ]) {
    test(`si falla la validación con ${status}, muestra el motivo y conserva el borrador`, async () => {
      ficha();
      for (let i = 0; i < attempts; i++) ml.validateAnswers.push({ status, body: { message: "servicio ocupado" } });
      await assert.rejects(publish(), (err) => detail.test(err.message) && err.message.includes("No se publicó nada"));
      assert.equal(ml.calls.filter((c) => c.path === "/items/validate").length, attempts);
      assert.equal(ml.created.length, 0);
      assert.equal(db.product.length, 0);
      assert.equal(row().state, "draft");
    });
  }

  test("ya está en la web con ese SKU: usa ese producto y no crea otro", async () => {
    ficha();
    db.product.push({ id: 40, name: "AURICULARES LP40", sku: "aur1", stock: 9, active: true, hiddenByAdmin: false, images: [], visibility: "AMBOS" });
    const r = await publish();
    assert.equal(r.ok, true, r.message);
    assert.equal(db.product.length, 1);
    assert.equal(r.productId, 40);
    assert.ok(r.warnings.some((w) => w.startsWith("Ese SKU ya estaba en la web")));
  });

  test("solo la web: no toca Mercado Libre", async () => {
    ficha({ channels: { ml: false, web: true } });
    const before = ml.calls.length;
    const r = await publish();
    assert.equal(r.ok, true, r.message);
    assert.equal(r.message, "Publicado en la web.");
    assert.equal(ml.calls.length, before);
    assert.equal(db.product.length, 1);
  });

  test("la versión vieja no publica (otra persona guardó antes)", async () => {
    ficha();
    await assert.rejects(publisher.publish(FICHA, { version: 2 }, "Ana", ctx()), (err) => err.status === 409);
    assert.equal(ml.created.length, 0);
  });
});

describe("antes de publicar", () => {
  beforeEach(reset);

  test("la confirmación avisa qué ya está en Mercado Libre (sin distinguir mayúsculas)", async () => {
    ficha();
    db.mlListing.push({ id: 1, itemId: "MLA1000077", variationId: "", title: "Auriculares", sku: "aur1", status: "active", permalink: "https://articulo.mercadolibre.com.ar/MLA-1000077" });
    const p = await publisher.preview(FICHA);
    assert.equal(p.mlMode, "OBSERVAR");
    assert.deepEqual(p.listings[0].existing, { itemId: "MLA1000077", permalink: "https://articulo.mercadolibre.com.ar/MLA-1000077", status: "active" });
  });

  test("GP-33/HT-404 sugiere GP33 sin confundir GP330 ni vincular automáticamente", async () => {
    for (const [i, sku] of ["GP330", "GP33"].entries()) db.mlListing.push({ itemId: "MLA100007" + i, sku, title: "Título diferente", status: "active" });
    const draft = await fichas.create({ sku: "GP-33/HT-404" }, "Ana");
    assert.equal(draft.inMl, null);
    assert.deepEqual(draft.possibleMl.map((l) => l.sku), ["GP33"]);
    assert.deepEqual((await fichas.similar(draft.id, "Carcasa")).similar.filter((s) => s.where === "ml_activa").map((s) => s.sku), ["GP33"]);
  });

  test("solo elimina la versión vista de un borrador", async () => {
    ficha();
    db.pubFoto.length = 0;
    await assert.rejects(fichas.remove(FICHA, 2), (err) => err.status === 409);
    row().state = "published";
    await assert.rejects(fichas.remove(FICHA, 3), (err) => err.status === 409);
    row().state = "draft";
    await fichas.remove(FICHA, 3);
    assert.equal(db.pubFicha.length, 0);
  });

  test("los precios se leen de los canales aunque la ficha conserve el importe original", async () => {
    ficha();
    const id = "MLA1000077";
    Object.assign(row(), { state: "published", productId: 40, result: { alreadyInMl: [{ itemIds: [id] }] } });
    db.product.push({ id: 40, visibility: "AMBOS", currency: "ARS", price: 15000, salePrice: 14000, wholesalePrice: 12000 });
    const [card] = await fichas.list();
    assert.deepEqual(card.webPrices.map((p) => p.min), [14000, 12000]);
    assert.deepEqual(card.mlIds, [id]);
    let price = 16000;
    // Cada publicación por su lado: /items/MLA…?attributes=… (la consulta de siempre). Las juntas fallaron dos veces:
    // /items/bulk sin «body.» no traía el precio, y /items?ids=… (la forma vieja) fallaba entera (18/12/2026).
    const other = "MLA1000078";
    const gone = "MLA1000079";
    const down = "MLA1000080";
    const asked = [];
    const live = { ...ctx(), fetchImpl: async (url) => {
      const u = new URL(url);
      const itemId = u.pathname.replace("/items/", "");
      asked.push(itemId);
      assert.match(u.pathname, /^\/items\/MLA\d+$/);
      assert.equal(u.searchParams.get("attributes"), "id,price,currency_id,seller_id,status");
      if (itemId === id) return Response.json({ id, seller_id: Number(cfg.expectedUserId), price, currency_id: "ARS", status: "active" });
      if (itemId === other) return Response.json({ id: other, seller_id: 1, price: 5, currency_id: "ARS" });
      if (itemId === gone) return Response.json({ message: "Item not found" }, { status: 404 });
      return Response.json({ message: "internal error" }, { status: 500 });
    } };
    let out = await fichas.liveMlPrices([id, other, gone, down], live);
    assert.deepEqual(asked.sort(), [id, other, gone, down].sort());
    assert.deepEqual(out.prices, { [id]: { amount: 16000, currency: "ARS", status: "active" } });
    assert.deepEqual(out.missing, {
      [other]: "es de otra cuenta de Mercado Libre",
      [gone]: "Mercado Libre no la encontró (código 404)",
      [down]: "Mercado Libre no la devolvió: internal error",
    }, "si falla una, las demás siguen y la que falló dice por qué");
    price = 17000;
    out = await fichas.liveMlPrices([id, other, gone], live);
    assert.equal(out.prices[id].amount, 17000);
  });

  test("precios de Mercado Libre: si pide esperar (429), frena la cuenta una vez y no sigue preguntando", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `MLA20000${10 + i}`);
    let calls = 0;
    const live = { ...ctx(), fetchImpl: async () => { calls++; return Response.json({ message: "too many" }, { status: 429 }); } };
    const out = await fichas.liveMlPrices(ids, live);
    assert.deepEqual(out.prices, {});
    assert.equal(Object.keys(out.missing).length, 10);
    assert.ok(Object.values(out.missing).every((m) => m === "Mercado Libre pidió esperar un rato antes de seguir consultando"));
    assert.ok(calls <= 4, `preguntó ${calls} veces`);
    assert.equal(db.mlAccount[0].pauseLevel, 1, "el freno se pone una sola vez");
  });

  test("al crear la ficha avisa si el código ya está en la web o en Mercado Libre (también una variante)", async () => {
    db.product.push({ id: 40, name: "AURICULARES LP40", sku: "AUR9", stock: 1 });
    db.mlListing.push({ id: 1, itemId: "MLA1000099", variationId: "", title: "Auriculares negros", sku: "AUR9-NEGRO", status: "paused" });
    const f = await fichas.create({ sku: "aur9" }, "Ana");
    assert.equal(f.sku, "AUR9");
    assert.deepEqual([f.inWeb.id, f.inWeb.name], [40, "AURICULARES LP40"]);
    assert.equal(f.inMl.itemId, "MLA1000099");
    await assert.rejects(fichas.create({ sku: "Aur9" }, "Ana"), (err) => err.status === 409);
  });
});
