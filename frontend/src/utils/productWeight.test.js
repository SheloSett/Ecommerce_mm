import test from "node:test";
import assert from "node:assert/strict";
import { gramsFromKg, kgFromGrams } from "./productWeight.js";

test("el editor muestra gramos y conserva el peso al guardar y volver a abrir", () => {
  for (const [kg, grams] of [[0.039, "39"], [0.023, "23"], [0.1071, "107.1"], [1.25, "1250"], [0, "0"]]) {
    assert.equal(gramsFromKg(kg), grams);
    assert.equal(kgFromGrams(grams), String(kg));
  }
  assert.equal(kgFromGrams("107,1"), "0.1071");
  assert.equal(gramsFromKg(null), "");
  assert.equal(kgFromGrams(""), "");
});
