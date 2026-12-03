import { test } from "node:test";
import { attributeError, attributeWithUnit } from "./publicador.js";

test("materiales y usos libres, listas cerradas y campos opcionales sin completar", () => {
  const materials = { id: "MATERIALS", multiple: true, allowCustom: true, values: ["Aluminio", "Acero inoxidable"] };
  assert.equal(attributeError(materials, "Plástico; Aluminio"), "");
  assert.equal(attributeError(materials, ""), "");
  const uses = { id: "RECOMMENDED_USES", multiple: true, allowCustom: true, values: ["Manubrio", "Mesa"] };
  assert.equal(attributeError(uses, "Tabla de surf; Kayak"), "");
  const closed = { ...materials, allowCustom: false };
  assert.ok(attributeError(closed, "Aluminio; Plástico"));
  assert.equal(attributeError(closed, "Aluminio; Acero inoxidable"), "");
  assert.equal(attributeError(closed, ""), "");
  const boolean = { id: "IS_CURVED", allowCustom: false, values: ["Sí", "No"] };
  assert.equal(attributeError(boolean, "si"), "");
  assert.equal(attributeError(boolean, "No"), "");
  assert.equal(attributeError(boolean, ""), "");
  assert.ok(attributeError(boolean, "Tal vez"));
  assert.equal(attributeError({ number: true, multiple: true, allowCustom: true }, "2; 3"), "");
  assert.ok(attributeError({ number: true, multiple: true, allowCustom: true }, "2; tres"));
});

test("medidas del producto: completar centímetros y respetar unidades explícitas", () => {
  for (const [id, value] of [["WIDTH", "7"], ["HEIGHT", "6"], ["LENGTH", "8"]]) {
    const spec = { id, units: ["mm", "cm"], defaultUnit: "cm" };
    assert.equal(attributeError(spec, value), "");
    assert.equal(attributeWithUnit(spec, value), value + " cm");
    assert.equal(attributeWithUnit(spec, "2,5"), "2.5 cm");
    assert.equal(attributeWithUnit(spec, "20 mm"), "20 mm");
    assert.equal(attributeError(spec, value + " cm"), "");
    assert.match(attributeError(spec, value + " kg"), /mm, cm/);
    assert.equal(attributeError(spec, "6,5 mm"), "");
    assert.ok(attributeError(spec, "0 cm"));
    assert.equal(attributeError(spec, ""), "");
  }
  assert.equal(attributeError({ id: "COUNT", number: true }, "7"), "");
  assert.ok(attributeError({ id: "COUNT", number: true }, "7 cm"));
  assert.equal(attributeError({ id: "MODEL" }, "GP40"), "");
});

test("ángulos, pesos y valores múltiples aceptan números solos y conservan unidades explícitas", () => {
  const angle = { id: "ROTATION_ANGLE", units: ["°"], defaultUnit: "°" };
  assert.equal(attributeWithUnit(angle, "180"), "180 °");
  assert.equal(attributeWithUnit(angle, "180°"), "180°");
  assert.equal(attributeWithUnit(angle, "0"), "0 °");
  assert.equal(attributeWithUnit(angle, ""), "");
  assert.equal(attributeError(angle, "180"), "");
  assert.ok(attributeError(angle, "180 kg"));
  const weight = { id: "MAX_SUPPORTED_WEIGHT", units: ["g", "kg"], defaultUnit: "kg" };
  assert.equal(attributeWithUnit(weight, "1,5"), "1.5 kg");
  assert.equal(attributeWithUnit(weight, "250 g"), "250 g");
  const many = { ...angle, multiple: true };
  assert.equal(attributeWithUnit(many, "-2,5; 90°"), "-2.5 °, 90°");
  assert.equal(attributeError(many, "-2,5; 90°"), "");
  assert.ok(attributeError(many, "-2,5; 90 kg"));
  assert.equal(attributeWithUnit({ number: true }, "12"), "12");
});
import assert from "node:assert/strict";
import { stepOf, problemsByStep, faltanText, estadoText, firstStep, addWords, measure, withUnit, several, mlSearchLink, parseDecimal, showDecimal } from "./publicador.js";

test("precios y medidas con coma o punto (centavos)", () => {
  assert.equal(parseDecimal("29999,50"), 29999.5);
  assert.equal(parseDecimal("29.999,50"), 29999.5);
  assert.equal(parseDecimal("29.999"), 29999);
  assert.equal(parseDecimal("1.234.567"), 1234567);
  assert.equal(parseDecimal("29999.5"), 29999.5);
  assert.equal(parseDecimal("29999."), 29999);
  assert.equal(parseDecimal("29999,"), 29999, "a mitad de escribir los centavos");
  assert.equal(parseDecimal("12,345"), 12.35, "hasta 2 decimales");
  assert.equal(parseDecimal("$ 1.500"), 1500);
  assert.equal(parseDecimal(""), 0);
  assert.equal(parseDecimal("abc"), 0);
  assert.equal(parseDecimal("1,2,3"), 0);
  assert.equal(showDecimal(29999.5), "29999,5");
  assert.equal(showDecimal(0), "");
  assert.equal(parseDecimal(showDecimal(12.75)), 12.75);
});

test("a qué paso manda cada problema (igual que trastienda)", () => {
  assert.equal(stepOf("Falta verificar: stock real."), "revisar");
  assert.equal(stepOf("Falta al menos una foto para publicar."), "fotos");
  assert.equal(stepOf("La variante «Rojo» no tiene ninguna foto propia."), "fotos");
  assert.equal(stepOf("Cargá el stock de la variante «Rojo»."), "precio");
  assert.equal(stepOf("Completá el peso del paquete con un valor positivo en g."), "precio");
  assert.equal(stepOf("Falta el costo para la web."), "precio");
  assert.equal(stepOf("Elegí dónde publicarlo: Mercado Libre, la web o los dos."), "precio");
  assert.equal(stepOf("Falta categoría."), "datos");
  assert.deepEqual(problemsByStep(["Falta categoría.", "Falta el precio."]), { fotos: [], datos: ["Falta categoría."], precio: ["Falta el precio."], revisar: [] });
});

test("textos de lo que falta y del estado", () => {
  assert.equal(faltanText(0), "Completo");
  assert.equal(faltanText(1), "Falta 1 cosa");
  assert.equal(faltanText(3), "Faltan 3 cosas");
  assert.equal(estadoText("draft", 0), "Listo para publicar");
  assert.equal(estadoText("draft", 2), "Le faltan 2 cosas");
  assert.equal(estadoText("published"), "Publicado");
  assert.equal(estadoText("partial"), "Hay que revisar");
});

test("con qué paso se abre la ficha", () => {
  assert.equal(firstStep({ state: "published", photos: [{}], problems: [] }), "revisar");
  assert.equal(firstStep({ state: "draft", photos: [], problems: [] }), "fotos");
  assert.equal(firstStep({ state: "draft", photos: [{}], problems: ["Hay 11 fotos seleccionadas."] }), "fotos");
  assert.equal(firstStep({ state: "draft", photos: [{}], problems: ["Falta categoría.", "Falta el precio."] }), "datos");
  assert.equal(firstStep({ state: "draft", photos: [{}], problems: ["Falta el precio."] }), "precio");
  assert.equal(firstStep({ state: "draft", photos: [{}], problems: ["Falta verificar: stock real."] }), "revisar");
});

test("sumar palabras al título, medidas y varios valores", () => {
  assert.deepEqual(addWords("Soporte para gopro", "soporte gopro moto"), { title: "Soporte para gopro moto", added: 1 });
  assert.deepEqual(addWords("Soporte gopro", "soporte gopro"), { title: "Soporte gopro", added: 0 });
  assert.equal(measure("12 cm", "cm"), "12");
  assert.equal(measure("3,5 cm", "cm"), "3.5");
  assert.equal(measure("350 g", "g"), "350");
  assert.equal(measure("doce", "cm"), "");
  assert.equal(withUnit("12,5", "cm"), "12.5 cm");
  assert.equal(withUnit("", "cm"), "");
  assert.deepEqual(several("Windows, macOS; Linux"), ["Windows", "macOS", "Linux"]);
  assert.deepEqual(several("3,5 mm"), ["3,5 mm"]);
  assert.equal(mlSearchLink("Brazo extensor para cámara"), "https://listado.mercadolibre.com.ar/brazo-extensor-para-camara");
});
