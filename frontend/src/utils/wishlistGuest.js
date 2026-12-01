// Favoritos sin cuenta, guardados en el navegador (01/12/2026).
//
// Antes se guardaba el producto entero (precio, stock, fotos) en localStorage para siempre, y la página
// Favoritos dibujaba las tarjetas con eso: un visitante veía el precio y el stock del día que lo guardó.
// Ahora se guardan solo los ids y la página pide los productos al servidor (como "Visto recientemente").
// Lo ya guardado con el formato viejo (objetos con id) se sigue leyendo.

export const WISHLIST_GUEST_MAX = 100;

// Lo guardado → lista de ids (números enteros positivos, sin repetir, en el mismo orden).
// Acepta el formato nuevo ([5, 9]) y el viejo ([{ id: 5, name, price... }]); descarta lo que no se entiende.
export function guestWishlistIds(stored) {
  if (!Array.isArray(stored)) return [];
  const ids = [];
  for (const entry of stored) {
    const raw = entry !== null && typeof entry === "object" ? entry.id : entry;
    const id = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
    if (Number.isInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
    if (ids.length >= WISHLIST_GUEST_MAX) break;
  }
  return ids;
}

// Lo que se guarda: solo los ids de la lista (de productos o de ids)
export function guestWishlistToStore(list) {
  return guestWishlistIds(list);
}

// Arma la lista a mostrar con lo que respondió el servidor por cada id:
//   ids:   los guardados en el navegador (mandan el orden y qué hay; pueden haber cambiado mientras tanto)
//   shown: la lista que está en pantalla (de ahí salen los que no se pudieron traer)
//   fresh: Map id → producto (los que se pudieron traer)
//   gone:  Set de ids que el servidor dice que no existen (404): se sacan
// Los que no se pudieron traer por otro error quedan como estaban (o solo con el id).
export function mergeFreshWishlist(ids, shown, fresh, gone) {
  const byId = new Map((Array.isArray(shown) ? shown : []).map((p) => [p.id, p]));
  return guestWishlistIds(ids)
    .filter((id) => !gone.has(id))
    .map((id) => fresh.get(id) || byId.get(id) || { id });
}
