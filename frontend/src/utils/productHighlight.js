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

// skip: tildes que no cuentan en ese lugar (ej. en la sección "Productos destacados" del Home todos
// son destacados: ahí la tarjeta especial no distingue nada). Acepta un string o un array.
// Sin stock real (producto sin variantes, stock 0 y no ilimitado): tarjeta normal. Llamar a comprar
// algo que no se puede comprar confunde.
export function productHighlight(product, { skip = [] } = {}) {
  if (!product) return null;
  const skipped = Array.isArray(skip) ? skip : [skip];
  const hasVariants = product.hasVariants ?? (product._count?.variants ?? 0) > 0;
  if (!hasVariants && !product.stockUnlimited && product.stock === 0) return null;
  const key = ORDER.find((k) => isOn(product, k) && !skipped.includes(k));
  return key ? HIGHLIGHTS[key] : null;
}

// Los otros tildes del producto (los que no mandan), para mostrarlos como iconitos chicos.
export function secondaryHighlights(product, main) {
  if (!product || !main) return [];
  return ORDER.filter((k) => k !== main.key && isOn(product, k)).map((k) => HIGHLIGHTS[k]);
}
