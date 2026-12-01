import { test } from "node:test";
import assert from "node:assert/strict";
import { stepOf, problemsByStep, faltanText, estadoText, firstStep, addWords, measure, withUnit, several, mlSearchLink } from "./publicador.js";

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
  assert.equal(firstStep({ state: "draft", photos: [{}], problems: ["Falta categoría.", "Falta el precio."] }), "datos");
  assert.equal(firstStep({ state: "draft", photos: [{}], problems: ["Falta el precio."] }), "precio");
  assert.equal(firstStep({ state: "draft", photos: [{}], problems: ["Falta verificar: stock real."] }), "revisar");
});

test("sumar palabras al título, medidas y varios valores", () => {
  assert.deepEqual(addWords("Soporte para gopro", "soporte gopro moto"), { title: "Soporte para gopro moto", added: 1 });
  assert.deepEqual(addWords("Soporte gopro", "soporte gopro"), { title: "Soporte gopro", added: 0 });
  assert.equal(measure("12 cm", "cm"), "12");
  assert.equal(measure("350 g", "g"), "350");
  assert.equal(measure("doce", "cm"), "");
  assert.equal(withUnit("12,5", "cm"), "12.5 cm");
  assert.equal(withUnit("", "cm"), "");
  assert.deepEqual(several("Windows, macOS; Linux"), ["Windows", "macOS", "Linux"]);
  assert.deepEqual(several("3,5 mm"), ["3,5 mm"]);
  assert.equal(mlSearchLink("Brazo extensor para cámara"), "https://listado.mercadolibre.com.ar/brazo-extensor-para-camara");
});
