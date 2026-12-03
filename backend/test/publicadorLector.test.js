// Claude en el publicador (01/12/2026): el mismo pedido y post-proceso que trastienda (equipo/lector.py), con
// Claude simulado. Correr con: npm test
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const lector = require("../src/services/publicador/lector");
const P = require("../src/services/publicador/prompts");
const rules = require("../src/services/publicador/rules");

function fakeClaude(answer) {
  const calls = [];
  return {
    calls,
    beta: { messages: { create: async (req) => {
      calls.push(req);
      const r = await answer(req, calls.length);
      if (r instanceof Error) throw r;
      return { model: "claude-opus-5-5", stop_reason: r.stop_reason || "end_turn", content: [{ type: "text", text: JSON.stringify(r.json) }] };
    } } },
  };
}
const URL = (n) => `https://res.cloudinary.com/demo/image/upload/v1/publicador/f${n}.jpg`;
const urls = (n) => Array.from({ length: n }, (_, i) => URL(i + 1));
const team0 = { texto: "", unidades: 0, producto: { largo_cm: 0, ancho_cm: 0, alto_cm: 0, peso_g: 0 }, paquete: { largo_cm: 0, ancho_cm: 0, alto_cm: 0, peso_g: 0 }, fotos_del_papel: [] };
const DRAFT = {
  datos_del_equipo: { texto: "14 unidades, producto 10x5x2 cm", unidades: 14, producto: { largo_cm: 10, ancho_cm: 5, alto_cm: 2, peso_g: 0 }, paquete: { largo_cm: 0, ancho_cm: 0, alto_cm: 0, peso_g: 120 }, fotos_del_papel: [3] },
  tipo_de_producto: "brazo extensor para cámara", confianza: "alta",
  titulo: "Brazo Extensor Para Camara De Accion Con Tornillo Extra Y Llave De Ajuste Incluida",
  descripcion: "Brazo extensor de tres tramos.\nMedidas del paquete: 12 x 7 x 3 cm\n\nCARACTERÍSTICAS:\n- Color negro",
  marca: "", modelo: "", color: "Negro", codigo_de_barras: "4006381333932",
  atributos: [{ id: "MATERIAL", valor: "plástico", confirmado: true }, { id: "MOUNT", valor: "Rosca", confirmado: false }, { id: "OTRO", valor: "x", confirmado: true }],
  dudas: ["¿El tornillo viene incluido?"],
  fotos_con_problemas: [{ foto: 2, motivo: "Cartel de promoción" }, { foto: 3, motivo: "Papel escrito a mano" }, { foto: 9, motivo: "fuera" }],
};

describe("leer las fotos y armar la ficha", () => {
  test("conserva materiales y usos confirmados fuera de las sugerencias, sin abrir listas cerradas", async () => {
    const c = fakeClaude(() => ({ json: { ...DRAFT, atributos: [
      { id: "MATERIALS", valor: "Plástico; aluminio", confirmado: true },
      { id: "RECOMMENDED_USES", valor: "Tabla de surf", confirmado: true },
      { id: "MOUNT_TYPE", valor: "Inventado", confirmado: true },
      { id: "IS_CURVED", valor: "Tal vez", confirmado: true },
      { id: "ACCESSORIES", valor: "Correa", confirmado: false },
    ] } }));
    const d = await lector.draft(c, { sku: "GP105", urls: urls(1), category: "Soportes", attributes: [
      { id: "MATERIALS", name: "Materiales", allowCustom: true, multiple: true, values: ["Aluminio", "Acero inoxidable"] },
      { id: "RECOMMENDED_USES", name: "Usos recomendados", allowCustom: true, multiple: true, values: ["Manubrio", "Mesa"] },
      { id: "MOUNT_TYPE", name: "Montaje", allowCustom: false, values: ["Adhesivo", "Rosca"] },
      { id: "IS_CURVED", name: "Es curvo", allowCustom: false, values: ["Sí", "No"] },
      { id: "ACCESSORIES", name: "Accesorios", allowCustom: true, multiple: true, values: ["Tornillos"] },
    ] });
    assert.equal(d.attributes.MATERIALS, "Plástico, Aluminio");
    assert.equal(d.attributes.RECOMMENDED_USES, "Tabla de surf");
    assert.equal(d.attributes.MOUNT_TYPE, undefined);
    assert.equal(d.attributes.IS_CURVED, undefined);
    assert.equal(d.attributes.ACCESSORIES, undefined, "un valor libre también debe estar confirmado");
    assert.match(c.calls[0].messages[0].content.at(-1).text, /sugerencias \(también admite otros valores confirmados\): Aluminio, Acero inoxidable/);
  });

  test("el pedido: instrucciones de trastienda, esfuerzo alto, salida con esquema, fotos de 1568 px y la categoría", async () => {
    const c = fakeClaude(() => ({ json: DRAFT }));
    await lector.draft(c, { sku: "GP178", urls: urls(8), notes: "brazo para gopro", category: "Soportes", attributes: [
      { id: "MATERIAL", name: "Material", required: true, values: ["Plástico", "Metal"], multiple: false },
      { id: "MOUNT", name: "Montaje", required: true, values: [], multiple: false },
    ] });
    const req = c.calls[0];
    assert.equal(req.system, P.SYSTEM);
    assert.deepEqual(req.output_config, { effort: "high", format: { type: "json_schema", schema: lector.SCHEMA } });
    assert.deepEqual(req.betas, ["server-side-fallback-2026-07-01"]);
    const images = req.messages[0].content.filter((b) => b.type === "image");
    assert.equal(images.length, 6, "hasta 6 fotos");
    assert.match(images[0].source.url, /\/upload\/c_limit,w_1568,h_1568,q_85,f_jpg\/v1\/publicador\/f1\.jpg$/);
    const text = req.messages[0].content.at(-1).text;
    assert.match(text, /^Código interno del producto: GP178\./);
    assert.match(text, /Nota del equipo:\nbrazo para gopro/);
    assert.match(text, /- MATERIAL \| Material \| obligatoria \| opciones: Plástico, Metal/);
    assert.match(text, /Prepará el borrador de la ficha a partir de estas fotos\.$/);
  });

  test("post-proceso: título a 60, sin medidas del paquete en la descripción, membrete y cierre, atributos confirmados, código de barras que no da, papel y paquete", async () => {
    const c = fakeClaude(() => ({ json: DRAFT }));
    const d = await lector.draft(c, { sku: "GP178", urls: urls(4), category: "Soportes", attributes: [
      { id: "MATERIAL", name: "Material", required: true, values: ["Plástico", "Metal"], multiple: false },
      { id: "MOUNT", name: "Montaje", required: true, values: [], multiple: false },
    ] });
    assert.ok(d.title.length <= 60);
    assert.equal(d.title, "Brazo Extensor Para Camara De Accion Con Tornillo Extra Y");
    assert.ok(!/Medidas del paquete/.test(d.description));
    assert.ok(d.description.startsWith(rules.HEADER.replace(" / ", "\n")));
    assert.ok(d.description.endsWith(rules.CLOSING));
    assert.deepEqual(d.attributes, { BRAND: "Genérica", MODEL: "GP178", ITEM_CONDITION: "Nuevo", VALUE_ADDED_TAX: "21 %", IMPORT_DUTY: "0 %", SELLER_SKU: "GP178", MATERIAL: "Plástico" });
    assert.ok(d.doubts.includes("El código de barras leído en la foto (4006381333932) no da bien: copialo del envase."));
    assert.ok(d.doubts.includes("Mercado Libre pide «Montaje» y no se pudo confirmar con las fotos."), "lo no confirmado vuelve como duda");
    assert.deepEqual(d.paperPhotos, [3]);
    assert.deepEqual(d.photoIssues, [{ photo: 2, reason: "Cartel de promoción" }], "la del papel y la de fuera de rango no");
    assert.equal(d.stock, 14);
    assert.deepEqual(d.package, {
      SELLER_PACKAGE_LENGTH: { value: "12 cm", source: "margin" }, SELLER_PACKAGE_WIDTH: { value: "7 cm", source: "margin" },
      SELLER_PACKAGE_HEIGHT: { value: "3 cm", source: "margin" }, SELLER_PACKAGE_WEIGHT: { value: "120 g", source: "paper" },
    });
    assert.equal(d.confidence, "alta");
  });

  test("la ficha GP40 usa las medidas del producto aun si Claude no las repite en atributos", async () => {
    const paper = {
      ...team0, unidades: 5, producto: { largo_cm: 6, ancho_cm: 7, alto_cm: 8, peso_g: 48 },
      paquete: { largo_cm: 7, ancho_cm: 20, alto_cm: 20, peso_g: 70 },
    };
    const attributes = [
      { id: "LENGTH", units: ["cm"] }, { id: "WIDTH", units: ["mm"] }, { id: "HEIGHT", units: ["cm"] },
      { id: "WEIGHT", units: ["kg"] }, { id: "MAIN_COLOR", values: ["Blanco", "Azul"] }, { id: "IS_WATERPROOF", values: ["Sí", "No"] },
    ];
    const read = (patch) => lector.draft(fakeClaude(() => ({ json: { ...DRAFT, color: "Blanco", atributos: [], datos_del_equipo: paper, ...patch } })),
      { sku: "GP40", urls: urls(1), category: "Accesorios", attributes });
    const d = await read({});
    assert.deepEqual(attributes.map((a) => d.attributes[a.id]), ["6 cm", "70 mm", "8 cm", "0.048 kg", "Blanco", undefined]);
    assert.deepEqual(Object.values(d.package).map((p) => p.value), ["7 cm", "20 cm", "20 cm", "70 g"]);
    const partial = await read({ datos_del_equipo: { ...paper, producto: team0.producto }, color: "Azul, Blanco",
      atributos: [{ id: "IS_WATERPROOF", valor: "Si", confirmado: true }] });
    assert.equal(partial.attributes.IS_WATERPROOF, "Sí");
    assert.equal(partial.attributes.HEIGHT, undefined);
    assert.equal(partial.attributes.MAIN_COLOR, undefined);
  });

  test("en varios colores: el pedido lo dice y el color no se carga", async () => {
    const c = fakeClaude(() => ({ json: { ...DRAFT, datos_del_equipo: team0 } }));
    const d = await lector.draft(c, { sku: "GP178", urls: urls(2), colors: ["Negro", "Rojo"] });
    assert.match(c.calls[0].messages[0].content.at(-1).text, /se publica en varios colores \(Negro, Rojo\)/);
    assert.equal(d.attributes.COLOR, undefined);
  });

  test("Claude no quiere o se corta: mensaje para la persona", async () => {
    await assert.rejects(lector.draft(fakeClaude(() => ({ stop_reason: "refusal", json: {} })), { sku: "X", urls: urls(1) }), /no quiso procesar estas fotos/);
    await assert.rejects(lector.draft(fakeClaude(() => ({ stop_reason: "max_tokens", json: {} })), { sku: "X", urls: urls(1) }), /quedó incompleta/);
    await assert.rejects(lector.draft(null, { sku: "X", urls: urls(1) }), /ANTHROPIC_API_KEY/);
    await assert.rejects(lector.draft(fakeClaude(() => ({ json: DRAFT })), { sku: "X", urls: [] }), /Subí al menos una foto/);
  });
});

describe("separar por color, identificar y títulos", () => {
  test("separar: fotos chicas numeradas, cada foto en un solo lugar, un solo color = sin separar", async () => {
    const c = fakeClaude(() => ({ json: { colores: [{ color: "negro", fotos: [1, 3, 3] }, { color: "AZUL marino", fotos: [2, 1] }], comunes: [4], fotos_del_papel: [5, 9] } }));
    const r = await lector.sortPhotos(c, urls(5));
    assert.deepEqual(r, { colors: [{ value: "Negro", photos: [1, 3] }, { value: "Azul marino", photos: [2] }], paper: [5] });
    const content = c.calls[0].messages[0].content;
    assert.deepEqual(content[0], { type: "text", text: "Foto 1:" });
    assert.match(content[1].source.url, /c_limit,w_768,h_768,q_80,f_jpg/);
    assert.deepEqual(content.at(-1), { type: "text", text: "Separá estas 5 fotos por color." });
    const uno = await lector.sortPhotos(fakeClaude(() => ({ json: { colores: [{ color: "Negro", fotos: [1, 2] }], comunes: [], fotos_del_papel: [] } })), urls(2));
    assert.deepEqual(uno.colors, []);
    await assert.rejects(lector.sortPhotos(c, urls(1)), /entre 2 y 40/);
  });

  test("qué fotos mira el borrador: el papel, una por color, el resto", () => {
    assert.deepEqual(lector.pick(8, null), [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(lector.pick(8, { paper: [7], colors: [{ photos: [3] }, { photos: [5, 6] }] }), [6, 2, 4, 0, 1, 3]);
  });

  test("identificar y títulos", async () => {
    const id = await lector.identify(fakeClaude(() => ({ json: { tipo_de_producto: "brazo extensor", busqueda: "brazo  extensor   gopro" } })), urls(2), "");
    assert.deepEqual(id, { productType: "brazo extensor", query: "brazo extensor gopro" });
    const c = fakeClaude(() => ({ json: { titulos: ["Brazo extensor para GoPro", "Brazo extensor para GoPro", "Actual"] } }));
    const t = await lector.titles(c, "Actual", { BRAND: "Genérica", MODEL: "" }, ["soporte gopro"]);
    assert.deepEqual(t, ["Brazo extensor para GoPro"]);
    assert.match(c.calls[0].messages[0].content[0].text, /Datos confirmados:\n- BRAND: Genérica\n\nBúsquedas más frecuentes de la categoría:\n- soporte gopro$/);
  });
});
