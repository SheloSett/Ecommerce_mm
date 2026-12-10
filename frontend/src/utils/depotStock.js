// "Se consigue del proveedor" (10/12/2026). Un producto o variante ilimitado (∞) que además cuenta lo que
// hay en el depósito: la web lo sigue vendiendo igual que siempre aunque el depósito llegue a 0; Mercado
// Libre recibe lo del depósito + un colchón (depotBuffer, 10 si no se cambia); cada venta descuenta del
// depósito, que puede quedar negativo (= vendidos sin tenerlos, hay que pedirlos al proveedor). Cuando se
// termina llega un WhatsApp a la tienda. Las cuentas del servidor están en backend/src/utils/depotStock.js.
//
// stockUnlimited = true + depotBuffer = número  →  "se consigue" (cuenta el depósito)
// stockUnlimited = true + depotBuffer = null    →  ∞ de siempre (no cuenta nada)

export const DEFAULT_DEPOT_BUFFER = 10;
export const MAX_DEPOT_BUFFER = 999;

export function isCounted(row) {
  return Boolean(row?.stockUnlimited) && Number.isInteger(row?.depotBuffer);
}

// "depósito 3". Con el depósito en negativo: "depósito 0 (2 sin tener)" — se vendieron 2 que no había y
// hay que pedirlos al proveedor.
export function depotText(row) {
  const n = Number(row?.stock) || 0;
  return n < 0 ? `depósito 0 (${-n} sin tener)` : `depósito ${n}`;
}

// Lo que se ve en una lista: "∞" o "∞ · depósito 3"
export function unlimitedLabel(row) {
  return isCounted(row) ? `∞ · ${depotText(row)}` : "∞";
}

// Lo que se ve del stock de la web de una unidad de Mercado Libre ({ qty, stockUnlimited, depotBuffer }):
// el número, "∞" o "∞ · depósito 3"
export function mlUnitStockLabel(unit) {
  if (!unit) return null;
  return unit.stockUnlimited ? unlimitedLabel({ ...unit, stock: unit.qty }) : unit.qty;
}

// Error del colchón escrito en un formulario, o null si está bien ("" = el de siempre, 10).
export function depotBufferError(raw) {
  const s = String(raw ?? "").trim();
  if (s === "") return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > MAX_DEPOT_BUFFER) {
    return `El colchón para Mercado Libre tiene que ser un número entero entre 0 y ${MAX_DEPOT_BUFFER}`;
  }
  return null;
}

// Número con el que arranca el cuadro "Hay en el depósito" al marcar "se consigue". Si lo guardado era un
// ∞ común, el número que tenía no es del depósito (quedó de antes de ponerle ∞): arranca vacío para que se
// escriba. Si era un stock limitado, ese número es lo que hay.
export function depotStartStock(saved, currentStock) {
  if (saved?.stockUnlimited && !isCounted(saved)) return "";
  return currentStock ?? "";
}
