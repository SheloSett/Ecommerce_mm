// Tarjeta llamativa de la tienda (ProductCard + components/product-highlight.css).
// Un producto con algún tilde de la ficha (Oportunidad única, Más vendido, Oferta en Home, Destacado
// en Home) se muestra con una tarjeta distinta que invita a comprarlo. Si tiene varios tildes, manda
// uno solo, en este orden:
//   1. Oportunidad única (uniqueDeal): negro y rojo con fuego; el más fuerte, lo pidió el dueño
//      para las oportunidades que no se repiten.
//   2. Más vendido (hotSeller): es la prueba de que otros lo compran.
//   3. Oferta (onSale): el precio es la razón para comprar ya.
//   4. Destacado (featured): lo elige la tienda, el más general.

export const HIGHLIGHTS = {
  // ribbon: el texto de la cinta en dos renglones (en uno no entra en la esquina de la foto del celular)
  uniqueDeal: { key: "uniqueDeal", theme: "ph-unique", label: "Oportunidad única", ribbon: "Oportunidad\núnica", icon: "local_fire_department", cta: "¡No te la pierdas!" },
  hotSeller:  { key: "hotSeller",  theme: "ph-hot",    label: "Más vendido",       icon: "local_fire_department", cta: "¡Lo quiero!" },
  onSale:     { key: "onSale",     theme: "ph-sale",   label: "Oferta",            icon: "bolt",                  cta: "¡Aprovechalo!" },
  featured:   { key: "featured",   theme: "ph-star",   label: "Destacado",         icon: "star",                  cta: "¡Lo quiero!" },
};

const ORDER = ["uniqueDeal", "hotSeller", "onSale", "featured"];

// ¿Tiene ese tilde? También vale si el producto está en una categoría que les pone esa tarjeta a todos
// sus productos (Admin → Categorías → "Tarjeta de sus productos", ej. "Oportunidades únicas"): el dueño
// quiere elegirla por categoría sin tildarlos uno por uno (01/12/2026). Si con eso un producto termina con
// varios (los suyos y los de sus categorías), gana el más fuerte según ORDER y el resto van de iconitos.
// Las listas de la tienda traen categories[].productHighlight.
// Antes (unas horas): solo Oportunidad única, con categories[].uniqueDeal.
const isOn = (product, k) =>
  product[k] === true || (Array.isArray(product.categories) && product.categories.some((c) => c?.productHighlight === k));

// Sin stock real: producto sin variantes, stock 0 y no ilimitado. Ahí va la tarjeta normal: llamar a
// comprar algo que no se puede comprar confunde. (Con variantes el stock del padre no es confiable.)
const noRealStock = (product) => {
  const hasVariants = product.hasVariants ?? (product._count?.variants ?? 0) > 0;
  return !hasVariants && !product.stockUnlimited && product.stock === 0;
};

// skip: tildes que no cuentan en ese lugar (ej. en la sección "Productos destacados" del Home todos
// son destacados: ahí la tarjeta especial no distingue nada). Acepta un string o un array.
export function productHighlight(product, { skip = [] } = {}) {
  if (!product) return null;
  const skipped = Array.isArray(skip) ? skip : [skip];
  if (noRealStock(product)) return null;
  const key = ORDER.find((k) => isOn(product, k) && !skipped.includes(k));
  return key ? HIGHLIGHTS[key] : null;
}

// ─── "Cómo se ve en la tienda" (recuadro de la ficha del producto en el admin) ─────────────────────
// Para que el admin no se confunda cuando un tilde "no se ve" porque lo pisa otro (01/12/2026).

const EMOJI = { uniqueDeal: "🔥", hotSeller: "🔥", onSale: "⚡", featured: "⭐" };
export const HIGHLIGHT_ORDER_TEXT = ORDER.map((k) => HIGHLIGHTS[k].label).join(" > ");

// De dónde sale cada tarjeta activa del producto: el tilde de la ficha y/o las categorías que se la
// ponen a todos sus productos. En el orden de prioridad (la primera es la que gana).
// → { winner, sources: [{ key, highlight, fromFlag, categories: [nombres] }], extras, noStock }
// winner es lo mismo que productHighlight(product) (sin skip); null sin stock real o sin tarjetas.
export function highlightSources(product) {
  if (!product) return { winner: null, sources: [], extras: [], noStock: false };
  const cats = Array.isArray(product.categories) ? product.categories : [];
  const sources = ORDER.map((k) => ({
    key: k,
    highlight: HIGHLIGHTS[k],
    fromFlag: product[k] === true,
    categories: cats.filter((c) => c?.productHighlight === k).map((c) => c.name || "(sin nombre)"),
  })).filter((s) => s.fromFlag || s.categories.length > 0);
  const noStock = noRealStock(product);
  const winner = noStock ? null : sources[0] || null;
  return { winner, sources, extras: winner ? sources.slice(1) : [], noStock };
}

// «A», «A» y «B», «A», «B» y «C»
const listaCategorias = (names) => {
  const q = names.map((n) => `«${n}»`);
  return q.length <= 1 ? q.join("") : `${q.slice(0, -1).join(", ")} y ${q[q.length - 1]}`;
};
// "porque está en la categoría «X»" / "en las categorías «X» y «Y»"
const enCategorias = (names) =>
  names.length === 1 ? `la categoría ${listaCategorias(names)}` : `las categorías ${listaCategorias(names)}`;
// Por qué tiene esa tarjeta: el tilde, las categorías o las dos cosas
const origen = (s) =>
  s.fromFlag && s.categories.length ? `por el tilde de la ficha y porque está en ${enCategorias(s.categories)}`
  : s.fromFlag ? "(tilde de la ficha)"
  : `porque está en ${enCategorias(s.categories)}`;
// Cómo se nombra una tarjeta que queda de iconito
const nombreIconito = (s) =>
  s.fromFlag ? `su tilde ${s.highlight.label}` : `la tarjeta ${s.highlight.label} de ${enCategorias(s.categories)}`;
const capitalizar = (t) => t.charAt(0).toUpperCase() + t.slice(1);

// Explicación en castellano simple: { title, detail, notes[] }.
// title: qué tarjeta tiene y por qué. detail: qué queda de iconito (o qué tendría con stock).
// notes: lugares de la tienda donde esa tarjeta no se distingue a propósito (ver skipHighlight).
export function explainHighlight(product) {
  const { winner, sources, extras, noStock } = highlightSources(product);
  const label = (s) => `${EMOJI[s.key]} ${s.highlight.label}`;
  if (noStock) {
    return {
      title: "Tarjeta normal porque no tiene stock",
      detail: sources.length
        ? `Cuando tenga stock se va a ver como ${label(sources[0])} ${origen(sources[0])}.`
        : "Tampoco tiene tildes ni categorías con tarjeta.",
      notes: [],
    };
  }
  if (!winner) {
    return { title: "Tarjeta normal: sin tildes ni categorías con tarjeta.", detail: null, notes: [] };
  }
  const detail = extras.length
    ? `${capitalizar(extras.map(nombreIconito).join(" y "))} ${extras.length === 1 ? "queda como iconito" : "quedan como iconitos"} (gana la más fuerte: ${HIGHLIGHT_ORDER_TEXT}).`
    : null;
  // Ahí no cuenta la ganadora: se ve con la que sigue, o como las demás si no hay otra
  const after = extras[0] ? `como ${label(extras[0])}` : "como las demás";
  const notes = [];
  if (winner.key === "featured") notes.push("En la sección «Productos destacados» del inicio se ve como las demás: ahí todos son destacados.");
  if (winner.key === "onSale") notes.push(`En la sección «Ofertas» del inicio y con el filtro «En oferta» del catálogo se ve ${after}: ahí todos son ofertas.`);
  if (winner.key === "hotSeller") notes.push(`En una categoría con la regla «Más vendidos» se ve ${after}: ahí todos lo son.`);
  return { title: `Se ve como ${label(winner)} ${origen(winner)}.`, detail, notes };
}

// Los otros tildes del producto (los que no mandan), para mostrarlos como iconitos chicos.
export function secondaryHighlights(product, main) {
  if (!product || !main) return [];
  return ORDER.filter((k) => k !== main.key && isOn(product, k)).map((k) => HIGHLIGHTS[k]);
}
