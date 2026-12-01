// Tests de la tarjeta llamativa (utils/productHighlight.js): qué tilde manda, cuándo no hay tarjeta
// especial y qué tildes no cuentan en las secciones del Home / el filtro "En oferta".
// Correr con: npm test (en frontend)
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { productHighlight, secondaryHighlights, HIGHLIGHTS } from "./productHighlight.js";

// Producto con stock y sin tildes; cada test le prende lo que necesita
const prod = (extra = {}) => ({
  id: 1, stock: 10, stockUnlimited: false,
  uniqueDeal: false, hotSeller: false, onSale: false, featured: false,
  ...extra,
});
const keyOf = (p, opts) => productHighlight(p, opts)?.key ?? null;

describe("productHighlight: qué tilde manda", () => {
  test("sin tildes → tarjeta normal (null)", () => {
    assert.equal(productHighlight(prod()), null);
  });

  test("cada tilde solo → su tarjeta", () => {
    assert.equal(keyOf(prod({ uniqueDeal: true })), "uniqueDeal");
    assert.equal(keyOf(prod({ hotSeller: true })), "hotSeller");
    assert.equal(keyOf(prod({ onSale: true })), "onSale");
    assert.equal(keyOf(prod({ featured: true })), "featured");
  });

  test("prioridad: Oportunidad única > Más vendido > Oferta > Destacado", () => {
    assert.equal(keyOf(prod({ uniqueDeal: true, hotSeller: true, onSale: true, featured: true })), "uniqueDeal");
    assert.equal(keyOf(prod({ hotSeller: true, onSale: true, featured: true })), "hotSeller");
    assert.equal(keyOf(prod({ onSale: true, featured: true })), "onSale");
    assert.equal(keyOf(prod({ uniqueDeal: true, featured: true })), "uniqueDeal");
  });

  test("solo cuenta true (no valores 'truthy' ni campos que no vinieron)", () => {
    assert.equal(keyOf(prod({ featured: "true", hotSeller: 1 })), null);
    assert.equal(keyOf({ id: 2, stock: 5 }), null); // lista vieja sin uniqueDeal ni los otros
  });

  test("devuelve el tema, el texto de la cinta y el del botón", () => {
    const h = productHighlight(prod({ uniqueDeal: true }));
    assert.equal(h, HIGHLIGHTS.uniqueDeal);
    assert.equal(h.theme, "ph-unique");
    assert.equal(h.cta, "¡No te la pierdas!");
    assert.match(h.ribbon, /\n/); // la cinta va en dos renglones
  });

  test("sin producto → null", () => {
    assert.equal(productHighlight(null), null);
    assert.equal(productHighlight(undefined), null);
  });
});

describe("productHighlight: sin stock real → tarjeta normal", () => {
  test("sin variantes, stock 0 y no ilimitado → null aunque tenga tildes", () => {
    assert.equal(productHighlight(prod({ stock: 0, uniqueDeal: true, hotSeller: true })), null);
  });

  test("stock ilimitado con stock 0 → sigue especial", () => {
    assert.equal(keyOf(prod({ stock: 0, stockUnlimited: true, onSale: true })), "onSale");
  });

  test("con variantes el stock del padre no cuenta (hasVariants o _count.variants)", () => {
    assert.equal(keyOf(prod({ stock: 0, hasVariants: true, featured: true })), "featured");
    assert.equal(keyOf(prod({ stock: 0, _count: { variants: 3 }, featured: true })), "featured");
  });

  test("hasVariants manda sobre _count (un mayorista puede ver _count 0 con variantes reales)", () => {
    assert.equal(keyOf(prod({ stock: 0, hasVariants: true, _count: { variants: 0 }, hotSeller: true })), "hotSeller");
    assert.equal(keyOf(prod({ stock: 0, hasVariants: false, _count: { variants: 2 }, hotSeller: true })), null);
  });

  test("stock bajo pero mayor que 0 → sigue especial", () => {
    assert.equal(keyOf(prod({ stock: 1, hotSeller: true })), "hotSeller");
  });
});

describe("productHighlight: secciones del Home y filtro 'En oferta' (skip)", () => {
  test("sección Productos destacados (skip featured): un destacado solo → normal", () => {
    assert.equal(keyOf(prod({ featured: true }), { skip: "featured" }), null);
  });

  test("sección Productos destacados: si además es Más vendido u Oportunidad única, resalta por eso", () => {
    assert.equal(keyOf(prod({ featured: true, hotSeller: true }), { skip: "featured" }), "hotSeller");
    assert.equal(keyOf(prod({ featured: true, uniqueDeal: true }), { skip: "featured" }), "uniqueDeal");
  });

  test("sección Ofertas / filtro En oferta (skip onSale): oferta sola → normal; oferta + destacado → destacado", () => {
    assert.equal(keyOf(prod({ onSale: true }), { skip: "onSale" }), null);
    assert.equal(keyOf(prod({ onSale: true, featured: true }), { skip: "onSale" }), "featured");
  });

  test("Oportunidad única no tiene sección: se ve especial en todos lados", () => {
    assert.equal(keyOf(prod({ uniqueDeal: true }), { skip: "featured" }), "uniqueDeal");
    assert.equal(keyOf(prod({ uniqueDeal: true }), { skip: "onSale" }), "uniqueDeal");
  });

  test("skip acepta un array y undefined (catálogo sin filtro)", () => {
    assert.equal(keyOf(prod({ onSale: true, featured: true }), { skip: ["onSale", "featured"] }), null);
    assert.equal(keyOf(prod({ onSale: true }), { skip: undefined }), "onSale");
  });
});

describe("secondaryHighlights: los otros tildes, como iconitos", () => {
  test("devuelve los que no mandan, en orden de prioridad", () => {
    const p = prod({ uniqueDeal: true, onSale: true, featured: true });
    const main = productHighlight(p);
    assert.deepEqual(secondaryHighlights(p, main).map((h) => h.key), ["onSale", "featured"]);
  });

  test("sin tarjeta especial → ninguno", () => {
    assert.deepEqual(secondaryHighlights(prod({ featured: true }), null), []);
  });

  test("con un solo tilde → ninguno", () => {
    const p = prod({ hotSeller: true });
    assert.deepEqual(secondaryHighlights(p, productHighlight(p)), []);
  });
});

// Categoría con "Tarjeta de sus productos" (Admin → Categorías, 01/12/2026): todos sus productos se ven
// con esa tarjeta sin el tilde en la ficha. Si un producto termina con varios (los suyos y los de sus
// categorías), gana el más fuerte y el resto van de iconitos.
describe("productHighlight: tarjeta que pone la categoría", () => {
  const cat = (productHighlight, id = 24) => ({ id, slug: "cat-" + id, productHighlight });
  const enCategoria = (extra = {}) => prod({ categories: [cat(null, 3), cat("uniqueDeal")], ...extra });

  test("un producto de una categoría de Oportunidades únicas lo es aunque no tenga el tilde", () => {
    assert.equal(keyOf(enCategoria()), "uniqueDeal");
  });

  test("cualquiera de las cuatro tarjetas se puede poner desde la categoría", () => {
    for (const k of ["uniqueDeal", "hotSeller", "onSale", "featured"]) {
      assert.equal(keyOf(prod({ categories: [cat(k)] })), k);
    }
  });

  test("choque con el tilde del producto: gana el más fuerte", () => {
    // categoría Oportunidad única + producto Más vendido → Oportunidad única (Más vendido de iconito)
    const p = enCategoria({ hotSeller: true });
    assert.equal(keyOf(p), "uniqueDeal");
    assert.deepEqual(secondaryHighlights(p, productHighlight(p)).map((h) => h.key), ["hotSeller"]);
    // categoría Destacado + producto Oferta → Oferta (Destacado de iconito)
    const q = prod({ onSale: true, categories: [cat("featured")] });
    assert.equal(keyOf(q), "onSale");
    assert.deepEqual(secondaryHighlights(q, productHighlight(q)).map((h) => h.key), ["featured"]);
  });

  test("dos categorías con tarjetas distintas: gana la más fuerte", () => {
    assert.equal(keyOf(prod({ categories: [cat("featured", 1), cat("hotSeller", 2)] })), "hotSeller");
  });

  test("lo que no cuenta en una sección tampoco cuenta si viene de la categoría", () => {
    // En "Productos destacados" del Home no cuenta Destacado, venga de la ficha o de la categoría
    assert.equal(keyOf(prod({ categories: [cat("featured")] }), { skip: "featured" }), null);
  });

  test("categorías sin tarjeta (o sin el dato) no cambian nada", () => {
    assert.equal(keyOf(prod({ categories: [cat(null, 3)] })), null);
    assert.equal(keyOf(prod({ categories: [{ id: 3, slug: "cables" }] })), null);
    assert.equal(keyOf(prod({ categories: null })), null);
    assert.equal(keyOf(prod({ categories: [cat("algo-raro")] })), null);
  });

  test("sin stock real sigue siendo tarjeta normal", () => {
    assert.equal(keyOf(enCategoria({ stock: 0 })), null);
  });
});
