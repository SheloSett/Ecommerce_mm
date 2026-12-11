// Reglas de la ficha del publicador (01/12/2026): las mismas de trastienda (equipo/domain.py) más la web.
// Funciones puras. Correr con: npm test
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const r = require("../src/services/publicador/rules");

const photos = (n) => Array.from({ length: n }, (_, i) => ({ id: `f${i + 1}`, url: `https://res.cloudinary.com/demo/image/upload/v1/publicador/f${i + 1}.jpg` }));
function listo(extra = {}) {
  const d = r.defaultData("GP178");
  return {
    ...d,
    title: "Brazo extensor para cámara de acción",
    category: "MLA1055",
    price: 9999,
    stock: 5,
    description: `${r.HEADER.replace(" / ", "\n")}\n\nBrazo extensor.\n\n${r.CLOSING}`,
    attributes: { ...d.attributes, SELLER_PACKAGE_LENGTH: "12 cm", SELLER_PACKAGE_WIDTH: "8 cm", SELLER_PACKAGE_HEIGHT: "3 cm", SELLER_PACKAGE_WEIGHT: "120 g" },
    facts_verified: true, photos_verified: true, package_verified: true, stock_verified: true,
    web: { cost: 4000, price: 8999, wholesalePrice: 6999, visibility: "AMBOS", categoryId: null, active: true },
    ...extra,
  };
}

describe("lo que le falta para publicar", () => {
  test("una ficha completa no tiene problemas", () => {
    assert.deepEqual(r.publishProblems(listo(), photos(3)), []);
  });

  test("la ficha recién creada: los cuatro tildes, foto, precio, categoría, stock, paquete y lo de la web", () => {
    const p = r.publishProblems(r.defaultData("GP178"), []);
    assert.deepEqual(p.slice(0, 4), [
      "Falta verificar: datos reales del producto.", "Falta verificar: fotos reales y sin contenido prohibido.",
      "Falta verificar: medidas y peso del paquete medidos.", "Falta verificar: stock real.",
    ]);
    for (const m of ["Falta al menos una foto para publicar.", "Falta el precio.", "Falta categoría.", "Se necesita stock mayor que cero para publicar.",
      "Completá el largo del paquete con un valor positivo en cm.", "Completá el peso del paquete con un valor positivo en g.",
      "Falta el costo para la web.", "Falta el precio minorista de la web.", "Falta el precio mayorista de la web."]) {
      assert.ok(p.includes(m), m);
    }
    assert.ok(!p.some((x) => /membrete/.test(x)), "la descripción vacía de fábrica ya trae membrete y cierre");
  });

  test("código de barras con el dígito verificador mal; membrete; emojis; TecnoVip; IVA; R36s", () => {
    const p = r.publishProblems(listo({
      title: "Consola R36s TecnoVip", price: 99000,
      description: "Sin membrete 😀",
      attributes: { ...listo().attributes, GTIN: "7791234567891", VALUE_ADDED_TAX: "10.5 %", IMPORT_DUTY: "0 %" },
    }), photos(2));
    assert.ok(p.includes("El código de barras 7791234567891 no da bien: revisá los números."));
    assert.ok(p.some((x) => /membrete IGWTStore/.test(x)));
    assert.ok(p.includes("Quitá los emojis de la descripción."));
    assert.ok(p.includes("La marca TecnoVip ya no se usa."));
    assert.ok(p.includes("El IVA debe ser 21%."));
    assert.ok(p.includes("Las consolas R36s no pueden bajar de $119.990."));
    assert.equal(r.gtinOk("4006381333931"), true);
    assert.equal(r.gtinOk("4006381333932"), false);
  });

  test("fotos: hasta 9 del producto (la décima es la placa); las apartadas no cuentan", () => {
    assert.ok(r.publishProblems(listo(), photos(10)).some((x) => /admite 9 fotos/.test(x)));
    assert.deepEqual(r.publishProblems(listo({ skip_photos: ["f10"] }), photos(10)), []);
    const skip_photos = ["f1", "f2"];
    const pending = () => r.publishProblems(listo({ skip_photos }), photos(13));
    assert.match(pending()[0], /11 fotos seleccionadas.*«No publicarla» en 2 fotos/);
    skip_photos.push("f3");
    assert.match(pending()[0], /10 fotos seleccionadas.*«No publicarla» en 1 foto/);
    skip_photos.push("f4");
    assert.deepEqual(pending(), []);
  });

  test("variantes: una sola, sin nombre, sin foto propia o sin stock", () => {
    const sola = r.publishProblems(listo({ variants: [{ value: "Negro", stock: 2, price: 0, photos: ["f1"] }], variant_attribute: "COLOR" }), photos(2));
    assert.ok(sola.includes("Hay una sola variante: agregá otra o quitá las variantes del paso Fotos."));
    const mal = r.publishProblems(listo({ variants: [{ value: "", stock: 0, price: 0, photos: [] }, { value: "Rojo", stock: 1, price: 0, photos: ["f2"] }] }), photos(2));
    assert.ok(mal.includes("Falta el nombre de la variante 1."));
    assert.ok(mal.includes("La variante «Variante 1» no tiene ninguna foto propia."));
    assert.ok(mal.includes("Cargá el stock de la variante «Variante 1»."));
  });

  test("solo en la web: no pide categoría, paquete ni membrete de Mercado Libre; solo en ML: no pide lo de la web", () => {
    const soloWeb = r.publishProblems(listo({ channels: { ml: false, web: true }, category: "", price: 0, description: "Texto", attributes: {} }), photos(1));
    assert.deepEqual(soloWeb, []);
    const variants = [{ value: "Negro", stock: 1, photos: ["f1"] }, { value: "Azul", stock: 1, photos: ["f2"] }];
    assert.deepEqual(r.publishProblems(listo({ channels: { ml: false, web: true }, variants }), photos(12)), []);
    const soloMl = r.publishProblems(listo({ channels: { ml: true, web: false }, web: {} }), photos(1));
    assert.deepEqual(soloMl, []);
    assert.ok(r.publishProblems(listo({ channels: { ml: false, web: false } }), photos(1)).some((x) => /Elegí dónde/.test(x)));
  });

  test("a qué paso manda cada problema", () => {
    assert.equal(r.stepOf("Falta verificar: stock real."), "revisar");
    assert.equal(r.stepOf("Falta al menos una foto para publicar."), "fotos");
    assert.equal(r.stepOf("Cargá el stock de la variante «Rojo»."), "precio");
    assert.equal(r.stepOf("Falta el costo para la web."), "precio");
    assert.equal(r.stepOf("Falta categoría."), "datos");
  });
});

describe("datos de la ficha", () => {
  test("el proveedor es opcional y acepta solo un identificador entero positivo", () => {
    for (const supplierId of [undefined, null, ""]) {
      assert.equal(r.productData(listo({ web: { ...listo().web, supplierId } })).web.supplierId, null);
    }
    assert.equal(r.productData(listo({ web: { ...listo().web, supplierId: "12" } })).web.supplierId, 12);
    for (const supplierId of [0, -1, 1.5, "abc", 1e10]) {
      assert.throws(() => r.productData(listo({ web: { ...listo().web, supplierId } })), /Proveedor/);
    }
  });
  test("la web admite varias categorías; una ficha vieja con una sola sigue andando", () => {
    const web = (extra) => r.productData(listo({ web: { ...listo().web, ...extra } })).web;
    assert.deepEqual(web({ categoryIds: [3, "7", 3] }).categoryIds, [3, 7]);
    assert.deepEqual(web({ categoryIds: [] }).categoryIds, []);
    assert.deepEqual(web({ categoryIds: undefined, categoryId: 5 }).categoryIds, [5], "la de antes");
    assert.deepEqual(web({ categoryIds: undefined, categoryId: null }).categoryIds, []);
    assert.equal("categoryId" in web({ categoryId: 5, categoryIds: [6] }), false);
    for (const bad of [[0], [-1], ["abc"], [1.5]]) assert.throws(() => web({ categoryIds: bad }), /Categoría de la web/);
    assert.throws(() => web({ categoryIds: Array.from({ length: 51 }, (_, i) => i + 1) }), /Demasiadas categorías/);
  });
  test("lista blanca: un campo de más no pasa", () => {
    assert.throws(() => r.productData({ ...listo(), hack: 1 }), /campos no permitidos/);
  });
  test("con variantes el stock es la suma; una foto en dos variantes no; fotos ajenas se descartan", () => {
    const d = r.productData(listo({ variants: [{ value: "Negro", stock: 2, photos: ["f1", "zz"] }, { value: "Rojo", stock: 3, photos: ["f2"] }] }), ["f1", "f2"]);
    assert.equal(d.stock, 5);
    assert.deepEqual(d.variants[0].photos, ["f1"]);
    assert.throws(() => r.productData(listo({ variants: [{ value: "A", stock: 1, photos: ["f1"] }, { value: "B", stock: 1, photos: ["f1"] }] }), ["f1"]), /una sola variante/);
  });
  test("código de barras escrito en 'por qué no tiene' pasa a código; con código no va el motivo", () => {
    const d = r.productData(listo({ attributes: { ...listo().attributes, EMPTY_GTIN_REASON: "4006381333931" } }), []);
    assert.equal(d.attributes.GTIN, "4006381333931");
    assert.equal(d.attributes.EMPTY_GTIN_REASON, undefined);
  });
  test("categoría y precio inválidos", () => {
    assert.throws(() => r.productData(listo({ category: "XYZ" })), /Categoría inválida/);
    assert.throws(() => r.productData(listo({ price: -1 })), /Precio inválido/);
  });
});

describe("publicaciones que salen de una ficha", () => {
  test("una por color, con las fotos propias más las comunes, sin MAIN_COLOR y con SKU por color", () => {
    const d = listo({ variants: [{ value: "Negro", stock: 2, price: 0, photos: ["f1"] }, { value: "Azul marino", stock: 1, price: 12000, photos: ["f2"] }], variant_attribute: "COLOR", attributes: { ...listo().attributes, MAIN_COLOR: "Negro" } });
    const parts = r.listings(d, photos(3), "GP178");
    assert.deepEqual(parts.map((p) => [p.value, p.price, p.photos.map((f) => f.id), p.attributes.SELLER_SKU, p.attributes.COLOR, p.attributes.MAIN_COLOR]), [
      ["Negro", 9999, ["f1", "f3"], "GP178-NEGRO", "Negro", undefined],
      ["Azul marino", 12000, ["f2", "f3"], "GP178-AZULMARINO", "Azul marino", undefined],
    ]);
  });
});

describe("paquete desde el papel", () => {
  test("lo anotado del paquete tal cual; si solo está el producto, +2/+2/+1 cm; el peso del producto no se usa", () => {
    assert.deepEqual(r.packageProposal({ length: 10, width: 5, height: 2, weight: 100 }, { length: 0, width: 0, height: 0, weight: 0 }), {
      SELLER_PACKAGE_LENGTH: { value: "12 cm", source: "margin" },
      SELLER_PACKAGE_WIDTH: { value: "7 cm", source: "margin" },
      SELLER_PACKAGE_HEIGHT: { value: "3 cm", source: "margin" },
    });
    assert.deepEqual(r.packageProposal({}, { length: 15, width: 10, height: 4, weight: 250 }).SELLER_PACKAGE_WEIGHT, { value: "250 g", source: "paper" });
    assert.deepEqual(r.packageProposal({}, { height: "3,5" }).SELLER_PACKAGE_HEIGHT, { value: "3.5 cm", source: "paper" });
  });
});
