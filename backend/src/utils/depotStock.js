// Productos que "se consiguen del proveedor" (10/12/2026). Idea de la familia del dueño: de lo que el proveedor
// siempre tiene, contar igual lo que hay en el depósito, sin cortar la venta cuando se termina.
//
// Una unidad (producto sin variantes, o variante) "se consigue" cuando tiene stock ilimitado (∞) y depotBuffer
// (un número). Entonces:
//   - la web la sigue vendiendo como ∞ (todo lo que mira stockUnlimited no cambia: el cliente la ve igual);
//   - stock es lo que hay en el depósito: cada venta lo descuenta y puede quedar negativo (vendido sin tenerlo,
//     hay que comprarlo); una cancelación lo devuelve;
//   - a Mercado Libre se le manda el depósito (nunca menos de 0) + depotBuffer, el "colchón": así la
//     publicación no se pausa cuando el depósito llega a 0 (services/ml/mlSync.js);
//   - cuando el depósito se termina llega un WhatsApp de avisos a la tienda (services/depotAlert.service.js).
// Con depotBuffer null es el ∞ de siempre: no se cuenta nada.

const DEFAULT_DEPOT_BUFFER = 10; // lo eligió el dueño ("10 para todos, y si alguno necesita otro, en ese producto")
const MAX_DEPOT_BUFFER = 999;

/** ¿La unidad (fila de products o product_variants) es "se consigue"? */
function isCounted(row) {
  return !!row?.stockUnlimited && Number.isInteger(row?.depotBuffer);
}

/** ¿∞ sin contar (el de siempre)? */
function isPlainUnlimited(row) {
  return !!row?.stockUnlimited && !Number.isInteger(row?.depotBuffer);
}

/**
 * Lo que llega del panel para depotBuffer → { value } (null o un entero) o { error }. undefined = no vino
 * (no se toca). "" / null / "null" = deja de contar el depósito. true = el colchón de siempre.
 */
function parseDepotBuffer(raw) {
  if (raw === undefined) return { value: undefined };
  if (raw === null || raw === "" || raw === "null" || raw === false || raw === "false") return { value: null };
  if (raw === true || raw === "true") return { value: DEFAULT_DEPOT_BUFFER };
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0 || n > MAX_DEPOT_BUFFER) {
    return { error: `El colchón para Mercado Libre tiene que ser un número entero entre 0 y ${MAX_DEPOT_BUFFER}` };
  }
  return { value: n };
}

/**
 * depotBuffer que queda después de guardar. Sin ∞ no hay "se consigue": se borra (si no, volver a poner ∞
 * revivía un conteo viejo sin que nadie lo pidiera).
 */
function depotBufferAfter({ unlimitedAfter, asked, current }) {
  if (!unlimitedAfter) return null;
  return asked === undefined ? (Number.isInteger(current) ? current : null) : asked;
}

module.exports = { DEFAULT_DEPOT_BUFFER, MAX_DEPOT_BUFFER, isCounted, isPlainUnlimited, parseDepotBuffer, depotBufferAfter };
