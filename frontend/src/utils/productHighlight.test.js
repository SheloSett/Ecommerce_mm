// Tests de la tarjeta llamativa (utils/productHighlight.js): qué tilde manda, cuándo no hay tarjeta
// especial y qué tildes no cuentan en las secciones del Home / el filtro "En oferta".
// Correr con: npm test (en frontend)
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { productHighlight, secondaryHighlights, highlightSources, explainHighlight, HIGHLIGHTS, HIGHLIGHT_ORDER_TEXT } from "./productHighlight.js";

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

// ─── Recuadro "Cómo se ve en la tienda" de la ficha (highlightSources + explainHighlight) ───────────
const cat = (name, productHighlight) => ({ id: name.length, name, productHighlight });

describe("highlightSources: de dónde sale cada tarjeta", () => {
  test("tilde de la ficha y categorías, en orden de prioridad", () => {
    const p = prod({ hotSeller: true, categories: [cat("Oportunidades unicas!!", "uniqueDeal"), cat("Liquidación", "onSale"), cat("Audio", null)] });
    const r = highlightSources(p);
    assert.deepEqual(r.sources.map((s) => [s.key, s.fromFlag, s.categories]), [
      ["uniqueDeal", false, ["Oportunidades unicas!!"]],
      ["hotSeller", true, []],
      ["onSale", false, ["Liquidación"]],
    ]);
    assert.equal(r.winner.key, "uniqueDeal");
    assert.deepEqual(r.extras.map((s) => s.key), ["hotSeller", "onSale"]);
    assert.equal(r.noStock, false);
  });

  test("el ganador es el mismo que muestra la tienda (productHighlight)", () => {
    const casos = [
      prod({ featured: true, categories: [cat("Ofertas", "onSale")] }),
      prod({ uniqueDeal: true }),
      prod({ categories: [cat("Top", "hotSeller")] }),
      prod(),
    ];
    for (const p of casos) assert.equal(highlightSources(p).winner?.key ?? null, productHighlight(p)?.key ?? null);
  });

  test("tilde y categoría con la misma tarjeta: una sola fuente con las dos cosas", () => {
    const r = highlightSources(prod({ onSale: true, categories: [cat("A", "onSale"), cat("B", "onSale")] }));
    assert.equal(r.sources.length, 1);
    assert.equal(r.sources[0].fromFlag, true);
    assert.deepEqual(r.sources[0].categories, ["A", "B"]);
  });

  test("sin stock real: no hay ganador pero se informan las fuentes", () => {
    const r = highlightSources(prod({ stock: 0, uniqueDeal: true }));
    assert.equal(r.noStock, true);
    assert.equal(r.winner, null);
    assert.equal(r.sources[0].key, "uniqueDeal");
    assert.deepEqual(r.extras, []);
  });

  test("sin producto", () => {
    assert.deepEqual(highlightSources(null), { winner: null, sources: [], extras: [], noStock: false });
  });
});

describe("explainHighlight: el texto del recuadro", () => {
  test("pisada por una categoría: lo dice y explica el iconito y el orden", () => {
    const e = explainHighlight(prod({ hotSeller: true, categories: [cat("Oportunidades unicas!!", "uniqueDeal")] }));
    assert.equal(e.title, "Se ve como 🔥 Oportunidad única porque está en la categoría «Oportunidades unicas!!».");
    assert.equal(e.detail, `Su tilde Más vendido queda como iconito (gana la más fuerte: ${HIGHLIGHT_ORDER_TEXT}).`);
    assert.equal(HIGHLIGHT_ORDER_TEXT, "Oportunidad única > Más vendido > Oferta > Destacado");
  });

  test("tilde de la ficha solo", () => {
    const e = explainHighlight(prod({ onSale: true }));
    assert.equal(e.title, "Se ve como ⚡ Oferta (tilde de la ficha).");
    assert.equal(e.detail, null);
  });

  test("tilde y categoría a la vez", () => {
    const e = explainHighlight(prod({ featured: true, categories: [cat("Vidriera", "featured")] }));
    assert.equal(e.title, "Se ve como ⭐ Destacado por el tilde de la ficha y porque está en la categoría «Vidriera».");
  });

  test("varias categorías y varios iconitos", () => {
    const e = explainHighlight(prod({ featured: true, categories: [cat("Top", "hotSeller"), cat("Top 2", "hotSeller"), cat("Liq", "onSale")] }));
    assert.equal(e.title, "Se ve como 🔥 Más vendido porque está en las categorías «Top» y «Top 2».");
    assert.equal(e.detail, `La tarjeta Oferta de la categoría «Liq» y su tilde Destacado quedan como iconitos (gana la más fuerte: ${HIGHLIGHT_ORDER_TEXT}).`);
  });

  test("sin tildes ni categorías con tarjeta", () => {
    assert.equal(explainHighlight(prod({ categories: [cat("Audio", null)] })).title, "Tarjeta normal: sin tildes ni categorías con tarjeta.");
  });

  test("sin stock: tarjeta normal y qué tendría con stock", () => {
    const e = explainHighlight(prod({ stock: 0, categories: [cat("Oportunidades", "uniqueDeal")] }));
    assert.equal(e.title, "Tarjeta normal porque no tiene stock");
    assert.equal(e.detail, "Cuando tenga stock se va a ver como 🔥 Oportunidad única porque está en la categoría «Oportunidades».");
    assert.equal(explainHighlight(prod({ stock: 0 })).detail, "Tampoco tiene tildes ni categorías con tarjeta.");
  });

  test("avisa dónde no se distingue a propósito (secciones del inicio, filtro, regla)", () => {
    assert.deepEqual(explainHighlight(prod({ featured: true })).notes, [], "en Productos destacados del inicio ahora sí se distingue");
    assert.match(explainHighlight(prod({ onSale: true })).notes[0], /se ve como las demás/);
    assert.match(explainHighlight(prod({ onSale: true, featured: true })).notes[0], /se ve como ⭐ Destacado/);
    assert.match(explainHighlight(prod({ hotSeller: true })).notes[0], /regla «Más vendidos»/);
    assert.deepEqual(explainHighlight(prod({ uniqueDeal: true })).notes, []);
  });
});
