// Stock de una línea del carrito y tope de cantidad del carrito (página y lateral). 01/12/2026.
//
// Antes CartContext hacía `stock: dbItem.product?.stock ?? -1`: no miraba stockUnlimited y en una línea
// con variante usaba el stock del producto PADRE, que con variantes queda casi siempre en 0. Cart.jsx y
// CartDrawer.jsx topeaban la cantidad con Math.min(val, 0) y mandaban updateQuantity(id, 0): el servidor
// borra la línea con cantidad 0, así que escribir una cantidad en el cuadrito hacía desaparecer el producto.
//
// Ahora: ilimitado o desconocido → -1 (sin tope); línea con variante → el stock de la variante (el servidor
// lo manda en dbItem.variant desde el 01/12/2026; si no viene, se trata como desconocido). Y el cuadrito
// nunca manda 0: si el tope da menos de 1, no se topea y el servidor responde.

// dbItem: la línea tal como la responde el servidor (GET /carts/me, POST /carts/guest...).
// Devuelve el stock que se puede usar como tope, o -1 si no hay tope (ilimitado o no se sabe).
export function cartLineStock(dbItem) {
  if (!dbItem) return -1;
  if (dbItem.variantId) {
    const v = dbItem.variant;
    if (!v || v.stockUnlimited || typeof v.stock !== "number") return -1;
    return v.stock;
  }
  const p = dbItem.product;
  if (!p || p.stockUnlimited || typeof p.stock !== "number") return -1;
  return p.stock;
}

// Tope de cantidad para una línea ya mapeada (item.stock de CartContext). null = sin tope.
// El mayorista no tiene tope (va como cotización y el admin reparte). Un tope menor a 1 tampoco se usa:
// topear a 0 borraría la línea; mejor dejar que el servidor diga si no hay stock.
export function quantityCap(item, isMayorista) {
  if (isMayorista) return null;
  const s = item?.stock;
  if (typeof s !== "number" || s < 1) return null;
  return s;
}

// La cantidad que se manda al servidor desde el cuadrito: la escrita, sin pasar el tope. null si lo
// escrito no es una cantidad válida (vacío, letras, 0 o negativo): ahí no se manda nada.
export function cappedQuantity(rawValue, item, isMayorista) {
  const val = parseInt(rawValue, 10);
  if (Number.isNaN(val) || val < 1) return null;
  const cap = quantityCap(item, isMayorista);
  return cap == null ? val : Math.min(val, cap);
}

// El "+" se desactiva solo si ya está en el tope conocido.
// Antes: disabled={!isMayorista && item.stock !== -1 && item.quantity >= item.stock} (con stock 0 o
// desconocido quedaba trabado aunque la variante tuviera stock).
export function atQuantityCap(item, isMayorista) {
  const cap = quantityCap(item, isMayorista);
  return cap != null && (item?.quantity ?? 0) >= cap;
}
