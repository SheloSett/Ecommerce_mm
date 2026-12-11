// Tests de las marcas en una publicación (Publicar de nuevo, 11/12/2026). Correr con: npm test (desde frontend/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { brandsIn, brandWarnings } from "./mlBrands.js";

test("encuentra la marca como palabra, sin mayúsculas ni acentos", () => {
  assert.deepEqual(brandsIn("Pack X20 Cables Usb 3 En 1 Micro Sam 30 Pines"), ["SAM (Samsung)"]);
  assert.deepEqual(brandsIn("Cable para SAMSUNG Galaxy"), ["Samsung", "Galaxy"]);
  assert.deepEqual(brandsIn("Funda iPhone13 y cargador Lightning"), ["iPhone", "Lightning (Apple)"]);
  assert.deepEqual(brandsIn("Joystick compatible PS5"), ["PS"]);
  assert.deepEqual(brandsIn("Mochila Pokémon y Hello  Kitty"), ["Pokémon", "Hello Kitty"]);
  assert.deepEqual(brandsIn("Router tp-link"), ["TP-Link"]);
});

test("no confunde palabras que contienen una marca", () => {
  assert.deepEqual(brandsIn("Sampler de samsonite, ampliación, helper"), []);
  assert.deepEqual(brandsIn("Cable USB 3 en 1 micro 30 pines tipo C"), []);
  assert.deepEqual(brandsIn("Caja ps y pss"), [], "PS suelto no es PlayStation");
  assert.deepEqual(brandsIn(""), []);
  assert.deepEqual(brandsIn(null), []);
});

test("dice dónde sigue escrita la marca", () => {
  const w = brandWarnings({
    title: "Pack X20 Cables Micro Sam",
    description: "Cables originales Samsung.",
    attributes: [{ name: "Marca", value: "Samsung" }, { name: "Modelo", value: "3 en 1" }, { name: "Marca", value: "Genérica" }],
  });
  assert.deepEqual(w, [
    { where: "el título", brands: ["SAM (Samsung)"] },
    { where: "la descripción", brands: ["Samsung"] },
    { where: "la característica «Marca»", brands: ["Samsung"] },
  ]);
  assert.deepEqual(brandWarnings({ title: "Pack X20 Cables 3 en 1", description: "", attributes: [{ name: "Marca", value: "Genérica" }] }), []);
});
