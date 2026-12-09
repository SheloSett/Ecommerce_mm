// Tests de utils/mlLabels.js (etiquetas de Mercado Libre, 09/12/2026). Correr con: npm test (en frontend)
import { test } from "node:test";
import assert from "node:assert/strict";
import { labelsFileName, keepPrintable } from "./mlLabels.js";

test("el nombre del .zip lleva fecha y hora", () => {
  assert.equal(labelsFileName(new Date(2026, 11, 9, 7, 5)), "etiquetas-mercadolibre-2026-12-09-0705.zip");
  assert.equal(labelsFileName(new Date(2026, 0, 1, 23, 59), "pdf"), "etiquetas-mercadolibre-2026-01-01-2359.pdf");
});

test("la selección se queda solo con las que siguen en la lista y se pueden imprimir", () => {
  const sales = [{ orderId: "1", ok: true }, { orderId: "2", ok: false }, { orderId: "3", ok: true }];
  assert.deepEqual(keepPrintable(["1", "2", "9"], sales, (s) => s.ok), ["1"]);
  assert.deepEqual(keepPrintable([], sales, (s) => s.ok), []);
  assert.deepEqual(keepPrintable(["1"], null, () => true), []);
});
