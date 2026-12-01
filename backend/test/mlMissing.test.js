// Tests de "En la página y no en Mercado Libre": qué productos aparecen, sus candidatos (SKU, título,
// IA), "No es" y "No va en Mercado Libre", y la búsqueda con IA (con un cliente de Claude simulado:
// no se llama a ninguna API). Correr con: npm test
const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");

process.env.SECRETS_KEY = crypto.randomBytes(32).toString("base64");

const root = path.join(__dirname, "..");
const stub = (resolved, exportsObj) => { require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj }; };
const { makeFakePrisma } = require("./helpers/fakeMlDb");

let db;
let clock;
const fake = makeFakePrisma(() => db, () => clock.now());
stub(require.resolve("@prisma/client", { paths: [root] }), { PrismaClient: function FakePrismaClient() { return fake; } });
stub(require.resolve("../src/services/errorAlerts.service"), { reportError: () => {} });

const AnthropicLib = require("@anthropic-ai/sdk");
const Anthropic = AnthropicLib.Anthropic || AnthropicLib.default || AnthropicLib;
const mlMissing = require("../src/services/ml/mlMissing");
const mlMatchAi = require("../src/services/ml/mlMatchAi");
const controller = require("../src/controllers/ml.controller");

const T0 = Date.parse("2026-11-25T15:00:00Z");

function reset() {
  clock = { t: T0, now() { return new Date(this.t); }, advance(secs) { this.t += secs * 1000; } };
  db = {
    mlAccount: [{ id: 1, status: "CONECTADA", mode: "OBSERVAR", listingsAt: new Date(T0 - 3600 * 1000) }],
    mlPool: [], mlListing: [], mlCycle: [], mlProductNote: [], product: [], productVariant: [], movements: [],
  };
}

let nextPool = 1;
// Una publicación sin vincular (o vinculada, con unit) con su pozo.
function listing({ title, sku = null, status = "active", unit = null, itemId = null }) {
  const id = nextPool++;
  db.mlPool.push({ id, key: `UP:MLAU${1000 + id}`, productId: unit?.productId ?? null, variantId: unit?.variantId ?? null, active: false, status: "OK" });
  db.mlListing.push({ id, itemId: itemId || `MLA${100000 + id}`, variationId: "", poolId: id, title, sku, status, quantity: 3 });
  return id;
}
function product(data) {
  const row = { stock: 0, stockUnlimited: false, active: true, hiddenByAdmin: false, images: [], visibility: "AMBOS", ...data };
  db.product.push(row);
  return row.id;
}
function variant(data) {
  db.productVariant.push({ stock: 0, stockUnlimited: false, active: true, ...data });
}

// Cliente de Claude simulado: responde con lo que diga answer(pedido) y anota cada pedido.
function fakeClaude(answer) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        create: async (req) => {
          calls.push(req);
          const r = await answer(req, calls.length);
          if (r instanceof Error) throw r;
          return { stop_reason: r.stop_reason || "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: typeof r.text === "string" ? r.text : JSON.stringify(r.json) }] };
        },
      },
    },
  };
}
const idsIn = (text, letter) => [...text.matchAll(new RegExp(`^${letter}(\\d+):`, "gm"))].map((m) => Number(m[1]));
const productsAsked = (req) => idsIn(req.messages[0].content, "W");
const listingsSent = (req) => idsIn(req.system.map((b) => b.text).join("\n"), "L");

describe("qué productos aparecen", () => {
  beforeEach(reset);

  test("solo los que no tienen publicación vinculada; los despublicados a mano y los 'no va' quedan afuera", async () => {
    product({ id: 1, name: "Cargador 20W", stock: 5 });
    listing({ title: "Cargador 20W Original", unit: { productId: 1 } });
    product({ id: 2, name: "Funda Silicona", stock: 3 });
    product({ id: 3, name: "Mouse Viejo", hiddenByAdmin: true });
    product({ id: 4, name: "Tarjeta de Regalo" });
    db.mlProductNote.push({ productId: 4, skip: true, skipBy: "Dueño", dismissed: [] });

    const r = await mlMissing.listMissing();
    assert.deepEqual(r.products.map((p) => p.productId), [2]);
    assert.deepEqual(r.skipped, [{ productId: 4, name: "Tarjeta de Regalo", skipBy: "Dueño" }]);
    assert.equal(r.onMl, 1);
  });

  test("con variantes: aparece mientras quede alguna sin vincular, marcando cuáles ya están", async () => {
    product({ id: 1, name: "Auriculares X1" });
    variant({ id: 11, productId: 1, combination: [{ name: "Color", value: "Negro" }], stock: 2 });
    variant({ id: 12, productId: 1, combination: [{ name: "Color", value: "Blanco" }], stock: 4 });
    variant({ id: 13, productId: 1, combination: [{ name: "Color", value: "Rojo" }], active: false });
    listing({ title: "Auriculares X1 Negro", unit: { productId: 1, variantId: 11 } });
    const otra = listing({ title: "Auriculares X1 Negro Edicion Especial" });

    const [p] = (await mlMissing.listMissing()).products;
    assert.deepEqual(p.candidates.map((c) => [c.poolId, c.variantId]), [[otra, null]], "no propone una variante ya vinculada");
    assert.equal(p.linkedUnits, 1);
    assert.equal(p.totalUnits, 2, "la variante inactiva no cuenta");
    assert.equal(p.qty, 6);
    assert.deepEqual(p.variants.map((v) => [v.name, v.linked]), [["Negro", true], ["Blanco", false]]);

    listing({ title: "Auriculares X1 Blanco", unit: { productId: 1, variantId: 12 } });
    assert.equal((await mlMissing.listMissing()).products.length, 0);
  });
});

describe("candidatos", () => {
  beforeEach(reset);

  test("SKU igual, o el SKU seguido de '-color' como lo arma el publicador, con la variante adivinada", async () => {
    product({ id: 1, name: "Parlante Portatil", sku: "PX-200" });
    product({ id: 2, name: "Auriculares Bluetooth", sku: "AX1" });
    variant({ id: 21, productId: 2, combination: [{ name: "Color", value: "Negro" }] });
    variant({ id: 22, productId: 2, combination: [{ name: "Color", value: "Blanco" }] });
    const a = listing({ title: "Parlante Bluetooth Resistente Al Agua", sku: "px200" });
    const b = listing({ title: "Auriculares Inalambricos Tws Negro", sku: "AX1-NEG" });
    listing({ title: "Auriculares Inalambricos Tws Blanco", sku: "AX10-BLA" });

    const { products } = await mlMissing.listMissing();
    const p1 = products.find((p) => p.productId === 1);
    assert.deepEqual(p1.candidates.map((c) => [c.poolId, c.by]), [[a, "sku"]]);
    const p2 = products.find((p) => p.productId === 2);
    assert.deepEqual(p2.candidates.map((c) => [c.poolId, c.by, c.variantId]), [[b, "sku", 21]], "AX10-BLA no es AX1");
  });

  test("título parecido: hacen falta casi las mismas palabras; el modelo con números cuenta", async () => {
    product({ id: 1, name: "Parlante JBL Flip 6" });
    product({ id: 2, name: "Cable" });
    product({ id: 3, name: "Cargador Samsung 20W" });
    const flip = listing({ title: "Parlante Jbl Flip 6 Bluetooth Original" });
    listing({ title: "Parlante Jbl Charge 5 Bluetooth" });
    listing({ title: "Cargador Rapido Usb C Con Cable" });
    listing({ title: "Cargador Samsung 25W Super Rapido" });

    const { products } = await mlMissing.listMissing();
    assert.deepEqual(products.find((p) => p.productId === 1).candidates.map((c) => [c.poolId, c.by]), [[flip, "titulo"]]);
    assert.deepEqual(products.find((p) => p.productId === 2).candidates, [], "una palabra suelta no alcanza");
    assert.deepEqual(products.find((p) => p.productId === 3).candidates, [], "otra potencia es otro producto");
  });

  test("las publicaciones vinculadas, cerradas o que ya no aparecen no son candidatas", async () => {
    product({ id: 1, name: "Mouse Logitech M170", sku: "M170" });
    product({ id: 2, name: "Otro" });
    listing({ title: "Mouse Logitech M170", sku: "M170", unit: { productId: 2 } });
    listing({ title: "Mouse Logitech M170", sku: "M170", status: "sin_ver" });
    listing({ title: "Mouse Logitech M170", sku: "M170", status: "closed" });
    const ok = listing({ title: "Mouse Logitech M170 Inalambrico", status: "paused" });

    const p = (await mlMissing.listMissing()).products.find((x) => x.productId === 1);
    assert.deepEqual(p.candidates.map((c) => c.poolId), [ok]);
  });

  test("primero los que tienen candidato, después los de más stock", async () => {
    product({ id: 1, name: "Sin Nada Uno", stock: 50 });
    product({ id: 2, name: "Con Candidato", sku: "CC1", stock: 1 });
    product({ id: 3, name: "Sin Nada Dos", stockUnlimited: true });
    listing({ title: "Algo", sku: "CC1" });
    assert.deepEqual((await mlMissing.listMissing()).products.map((p) => p.productId), [2, 3, 1]);
  });

  test("'No es': el candidato no vuelve a aparecer (tampoco el de la IA)", async () => {
    product({ id: 1, name: "Funda iPhone 15", sku: "F15" });
    const a = listing({ title: "Funda Para iPhone 15 Silicona", sku: "F15" });
    const b = listing({ title: "Case Silicone 15" });
    db.mlProductNote.push({ productId: 1, dismissed: [], aiHints: [{ poolId: b, confidence: "media", reason: "Parece la misma" }] });

    let [p] = (await mlMissing.listMissing()).products;
    assert.deepEqual(p.candidates.map((c) => [c.poolId, c.by, c.reason]), [[a, "sku", null], [b, "ia", "Parece la misma"]]);

    assert.equal((await mlMissing.dismiss(1, a)).ok, true);
    assert.equal((await mlMissing.dismiss("1", String(b))).ok, true);
    [p] = (await mlMissing.listMissing()).products;
    assert.deepEqual(p.candidates, []);
    assert.deepEqual(db.mlProductNote[0].dismissed, [a, b]);
    assert.deepEqual(db.mlProductNote[0].aiHints, []);
  });

  test("'No es' y 'No va' con datos inválidos o que no existen", async () => {
    product({ id: 1, name: "X" });
    assert.equal((await mlMissing.dismiss("abc", 1)).status, 400);
    assert.equal((await mlMissing.dismiss(1, 999)).status, 404);
    assert.equal((await mlMissing.dismiss(999, 1)).status, 404);
    assert.equal((await mlMissing.setSkip(999, true)).status, 404);
    assert.equal((await mlMissing.setSkip("-1", true)).status, 400);
  });

  test("'No va en Mercado Libre' y volver a mostrarlo", async () => {
    product({ id: 1, name: "Servicio Tecnico" });
    assert.equal((await mlMissing.setSkip(1, true, "Ana")).ok, true);
    let r = await mlMissing.listMissing();
    assert.equal(r.products.length, 0);
    assert.equal(r.skipped[0].skipBy, "Ana");
    await mlMissing.setSkip(1, false, "Ana");
    r = await mlMissing.listMissing();
    assert.equal(r.products.length, 1);
    assert.equal(db.mlProductNote[0].skipBy, null);
  });
});

describe("búsqueda con IA", () => {
  beforeEach(reset);

  async function runAi(client, opts = {}) {
    const r = mlMatchAi.startAiSearch({ client, now: () => clock.now(), ...opts });
    assert.equal(r.ok, true, r.error);
    await r.promise;
    return mlMatchAi.aiStatus();
  }

  test("manda solo los productos sin candidato y las publicaciones sin vincular, y guarda lo validado", async () => {
    product({ id: 1, name: "Auriculares Inalambricos LP40", description: "<p>Auriculares <b>inalámbricos</b> Lenovo</p>" });
    product({ id: 2, name: "Cargador Samsung 25W", sku: "S25" });
    product({ id: 3, name: "Smartwatch D20" });
    const lp40 = listing({ title: "Lenovo Thinkplus Lp40 Pro Tws" });
    const s25 = listing({ title: "Cargador Original 25w", sku: "S25" });
    const linked = listing({ title: "Algo Vinculado", unit: { productId: 99 } });
    const dismissed = listing({ title: "Reloj Inteligente D20 Negro" });
    db.mlProductNote.push({ productId: 3, dismissed: [dismissed] });

    const client = fakeClaude(() => ({ json: { results: [
      { product: "W1", matches: [
        { listing: `L${lp40}`, confidence: "alta", reason: "Mismo modelo LP40" },
        { listing: `L${lp40}`, confidence: "alta", reason: "repetido" },
        { listing: "L9999", confidence: "alta", reason: "no existe" },
        { listing: `L${linked}`, confidence: "alta", reason: "vinculada" },
      ] },
      { product: "W3", matches: [{ listing: `L${dismissed}`, confidence: "alta", reason: "ya descartada" }] },
      { product: "W2", matches: [{ listing: `L${lp40}`, confidence: "alta", reason: "no se le preguntó" }] },
      { product: "W77", matches: [{ listing: `L${lp40}`, confidence: "alta", reason: "inventado" }] },
    ] } }));

    const st = await runAi(client);
    assert.equal(st.error, null);
    assert.equal(st.done, 2);
    assert.equal(st.found, 1);
    assert.equal(client.calls.length, 1);
    const req = client.calls[0];
    assert.deepEqual(productsAsked(req).sort(), [1, 3], "el 2 ya tiene candidato por SKU");
    assert.deepEqual(listingsSent(req).sort((a, b) => a - b), [lp40, s25, dismissed].sort((a, b) => a - b), "sin las vinculadas");
    assert.ok(req.messages[0].content.includes("Auriculares inalámbricos Lenovo"), "la descripción va sin HTML");

    const [p1] = (await mlMissing.listMissing()).products.filter((p) => p.productId === 1);
    assert.deepEqual(p1.candidates.map((c) => [c.poolId, c.by, c.confidence, c.reason]), [[lp40, "ia", "alta", "Mismo modelo LP40"]]);
    const note3 = db.mlProductNote.find((n) => n.productId === 3);
    assert.deepEqual(note3.aiHints, []);
    assert.deepEqual(note3.dismissed, [dismissed], "guardar lo de la IA no borra lo descartado");
    assert.ok(note3.aiCheckedAt);
  });

  test("el pedido: modelo, salida con esquema, respaldo ante una negativa, y la lista con caché", async () => {
    product({ id: 1, name: "Producto Uno" });
    listing({ title: "Publicacion Uno" });
    const client = fakeClaude(() => ({ json: { results: [] } }));
    await runAi(client);
    const req = client.calls[0];
    assert.equal(req.model, "claude-opus-5-5");
    assert.equal(req.output_config.format.type, "json_schema");
    assert.deepEqual(req.output_config.format.schema, mlMatchAi.SCHEMA);
    assert.equal(req.output_config.effort, "medium");
    assert.deepEqual(req.betas, ["server-side-fallback-2026-07-01"]);
    assert.equal(req.fallbacks, "default");
    assert.equal(req.system.length, 2);
    assert.equal(req.system[0].cache_control, undefined);
    assert.deepEqual(req.system[1].cache_control, { type: "ephemeral" });
    assert.ok(req.system[1].text.includes("Publicacion Uno"));
    assert.ok(!req.messages[0].content.includes("Publicacion Uno"), "las publicaciones no van en la parte que cambia");
  });

  test("de a 30 productos por pedido, con la misma lista de publicaciones en todos", async () => {
    for (let i = 1; i <= 65; i++) product({ id: i, name: `Producto Distinto ${i}` });
    listing({ title: "Una Publicacion" });
    const client = fakeClaude(() => ({ json: { results: [] } }));
    const st = await runAi(client);
    assert.deepEqual(client.calls.map((c) => productsAsked(c).length), [30, 30, 5]);
    assert.equal(new Set(client.calls.map((c) => c.system[1].text)).size, 1);
    assert.equal(st.done, 65);
  });

  test("no vuelve a preguntar por lo ya revisado, salvo que haya publicaciones nuevas sin vincular", async () => {
    product({ id: 1, name: "Producto Uno" });
    listing({ title: "Publicacion Uno" });
    db.mlListing[0].createdAt = new Date(T0 - 86400 * 1000);
    const client = fakeClaude(() => ({ json: { results: [] } }));
    await runAi(client);
    clock.advance(60);
    await runAi(client);
    assert.equal(client.calls.length, 1, "la segunda no pregunta nada");

    listing({ title: "Publicacion Vinculada", unit: { productId: 99 } });
    db.mlListing[1].createdAt = clock.now();
    clock.advance(60);
    await runAi(client);
    assert.equal(client.calls.length, 1, "una publicación nueva ya vinculada no cuenta");

    listing({ title: "Publicacion Nueva" });
    db.mlListing[2].createdAt = clock.now();
    clock.advance(60);
    await runAi(client);
    assert.equal(client.calls.length, 2);

    await runAi(client, { force: true });
    assert.equal(client.calls.length, 3, "force vuelve a preguntar");
  });

  test("sin publicaciones para comparar no llama a la IA y los deja revisados", async () => {
    product({ id: 1, name: "Producto Uno" });
    const client = fakeClaude(() => ({ json: { results: [] } }));
    const st = await runAi(client);
    assert.equal(client.calls.length, 0);
    assert.equal(st.done, 1);
    assert.ok(db.mlProductNote[0].aiCheckedAt);
  });

  test("un error de la IA corta la búsqueda con un mensaje claro; lo anterior queda guardado", async () => {
    for (let i = 1; i <= 40; i++) product({ id: i, name: `Producto Distinto ${i}` });
    listing({ title: "Una Publicacion" });
    const client = fakeClaude((req, n) => (n === 1 ? { json: { results: [] } } : Object.create(Anthropic.RateLimitError.prototype)));
    const st = await runAi(client);
    assert.equal(st.error, "La IA está saturada o sin saldo: probá en un rato");
    assert.equal(st.done, 30);
    assert.equal(db.mlProductNote.filter((n) => n.aiCheckedAt).length, 30);
    assert.equal(st.running, false);
  });

  test("respuesta cortada, negativa o ilegible: error, nada guardado", async () => {
    product({ id: 1, name: "Producto Uno" });
    listing({ title: "Publicacion Uno" });
    for (const [answer, message] of [
      [{ stop_reason: "max_tokens", text: "{\"results\": [" }, "La respuesta de la IA quedó cortada"],
      [{ stop_reason: "refusal", text: "" }, "La IA no quiso responder este grupo"],
      [{ text: "no es json" }, "La IA respondió algo que no se pudo leer"],
    ]) {
      db.mlProductNote = [];
      const st = await runAi(fakeClaude(() => answer));
      assert.equal(st.error, message);
      assert.equal(db.mlProductNote.length, 0);
    }
  });

  test("sin ANTHROPIC_API_KEY no arranca; una búsqueda a la vez", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const r = mlMatchAi.startAiSearch({});
      assert.equal(r.ok, false);
      assert.equal(r.status, 503);
      assert.equal(mlMatchAi.aiStatus().available, false);
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }

    product({ id: 1, name: "Producto Uno" });
    listing({ title: "Publicacion Uno" });
    let release;
    const gate = new Promise((r) => { release = r; });
    const client = fakeClaude(async () => { await gate; return { json: { results: [] } }; });
    const first = mlMatchAi.startAiSearch({ client, now: () => clock.now() });
    const second = mlMatchAi.startAiSearch({ client, now: () => clock.now() });
    assert.equal(first.started, true);
    assert.equal(second.started, false);
    assert.equal(mlMatchAi.aiStatus().running, true);
    release();
    await first.promise;
    assert.equal(client.calls.length, 1);
  });

  test("validate: identificadores raros, confianza inventada y textos largos", () => {
    const products = [{ productId: 5, dismissed: [] }];
    const out = mlMatchAi.validate({ results: [
      { product: " W5 ", matches: [
        { listing: "L1", confidence: "baja", reason: "x" },
        { listing: "L2; DROP", confidence: "alta", reason: "x" },
        { listing: "L3", confidence: "media", reason: `línea\nnueva ${"a".repeat(400)}` },
      ] },
      { product: "w5", matches: [{ listing: "L1", confidence: "alta", reason: "minúscula" }] },
      null,
    ] }, products, new Set([1, 2, 3]));
    const hints = out.get(5);
    assert.equal(hints.length, 1);
    assert.equal(hints[0].poolId, 3);
    assert.ok(!hints[0].reason.includes("\n"));
    assert.ok(hints[0].reason.length <= 161);
    assert.equal(mlMatchAi.validate(null, products, new Set()).size, 0);
  });
});

describe("panel", () => {
  beforeEach(reset);

  function call(handler, req) {
    return new Promise((resolve) => {
      const res = {
        statusCode: 200,
        status(c) { this.statusCode = c; return this; },
        json(body) { resolve({ status: this.statusCode, body }); return this; },
      };
      handler({ params: {}, body: {}, query: {}, user: { id: 1, role: "ADMIN", name: "Ana" }, ...req }, res);
    });
  }

  test("la lista trae el estado de la búsqueda con IA; 'No va' anota quién fue", async () => {
    product({ id: 1, name: "Producto Uno" });
    const list = await call(controller.listMissing, {});
    assert.equal(list.status, 200);
    assert.equal(list.body.products.length, 1);
    assert.equal(typeof list.body.ai.available, "boolean");

    const skip = await call(controller.skipProduct, { params: { productId: "1" }, body: { skip: true } });
    assert.equal(skip.status, 200);
    assert.equal(db.mlProductNote[0].skipBy, "Ana");

    const bad = await call(controller.dismissMatch, { params: { productId: "1" }, body: { poolId: "x" } });
    assert.equal(bad.status, 400);
  });
});

// 01/12/2026: "Publicar en Mercado Libre" desde la ficha recién creada o el listado de productos
describe("un solo producto (publicar desde la ficha o el listado)", () => {
  beforeEach(reset);

  test("trae sus candidatos, igual que la lista", async () => {
    product({ id: 1, name: "Parlante Portatil", sku: "PX-200" });
    const a = listing({ title: "Parlante Bluetooth Resistente Al Agua", sku: "px200" });
    const r = await mlMissing.missingOne(1);
    assert.equal(r.ok, true);
    assert.equal(r.product.productId, 1);
    assert.deepEqual(r.product.candidates.map((c) => c.poolId), [a]);
  });

  test("si ya está vinculado, avisa que ya está en Mercado Libre", async () => {
    product({ id: 1, name: "Cargador 20W", stock: 5 });
    listing({ title: "Cargador 20W Original", unit: { productId: 1 } });
    const r = await mlMissing.missingOne(1);
    assert.deepEqual([r.ok, r.onMl], [true, true]);
  });

  test("también los ocultos en la página (un producto solo para Mercado Libre se crea oculto)", async () => {
    product({ id: 3, name: "Mouse Solo ML", hiddenByAdmin: true, stock: 2 });
    const r = await mlMissing.missingOne(3);
    assert.equal(r.ok, true);
    assert.equal(r.product.productId, 3);
  });

  test("marcado como 'No va' aparece igual, con la marca; inválido o inexistente da error", async () => {
    product({ id: 4, name: "Tarjeta de Regalo" });
    db.mlProductNote.push({ productId: 4, skip: true, skipBy: "Dueño", dismissed: [] });
    assert.equal((await mlMissing.missingOne(4)).product.skipped, true);
    assert.equal((await mlMissing.missingOne("abc")).ok, false);
    assert.equal((await mlMissing.missingOne(999)).status, 404);
  });
});
