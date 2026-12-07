// El costo de cada pedido queda guardado (07/12/2026). Pedido del dueño: "si vendí hace dos semanas un vaso a
// 3.000 con costo 1.000, gané 2.000; si hoy el costo es 3.000, esa venta no puede marcar que no gané plata".
//
// Antes la ganancia (Dashboard, Métricas, Analíticas) usaba OrderItem.cost y, si era null, el costo de HOY del
// producto: al subir un costo se achicaba la ganancia de todo lo ya vendido. Ahora, cuando un pedido queda
// Abonado (APPROVED), a cada línea sin costo guardado se le guarda el del catálogo en ese momento: el de la
// variante si tiene, si no el del producto, y solo si está en la misma moneda que la línea (el mismo criterio
// de costoCatalogoEnMoneda en order.controller.js). Desde ahí no cambia, salvo que se edite en "Modificar
// pedido". Un producto sin costo cargado no se congela: cuando se le cargue, se guarda ese.
//
// Los pedidos viejos: el costo de aquel día no quedó guardado en el pedido, pero Compras sí anota, en cada
// compra, el costo que tenía el producto ANTES de esa compra (PurchaseItem.prevCost). Entonces, para un pedido
// anterior a una compra de ese producto, el costo de aquel día es el prevCost de la primera compra posterior
// al pedido. Si no hubo compras después, vale el costo de hoy (decisión del dueño: congelarlo). Lo que no se
// puede recuperar son los costos cambiados a mano en la ficha del producto: eso no dejó registro.
//
// Corre desde el cron de cada minuto, de a tandas: así cubre todos los caminos por los que un pedido llega a
// Abonado (Mercado Pago, venta manual, cotización aprobada, cambio de estado a mano) sin tocar ninguno.
const prisma = require("../lib/prisma");

const BATCH = 500;

/** El costo a guardar para una línea, o null si no hay uno válido. item: { currency, product: { cost, currency } }. */
function costToFreeze(item, variantCost = null) {
  const p = item?.product;
  if (!p) return null; // producto borrado: no hay de dónde sacarlo
  if ((p.currency || "ARS") !== (item.currency || "ARS")) return null; // costo en otra moneda: no se mezcla
  const cost = variantCost ?? p.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/**
 * El costo del producto en una fecha, según Compras: el prevCost de la primera compra de ese producto
 * registrada DESPUÉS de esa fecha. null si no hubo ninguna (el costo no cambió por compras desde entonces).
 * purchases: [{ prevCost, at: Date }] de ese producto.
 */
function costAtDate(purchases, date) {
  const t = new Date(date).getTime();
  const later = (purchases || []).filter((p) => p.prevCost != null && p.at.getTime() > t).sort((a, b) => a.at - b.at);
  return later.length ? later[0].prevCost : null;
}

/** Guarda el costo de las líneas de pedidos abonados que todavía no lo tienen. Devuelve cuántas guardó. */
async function freezeApprovedCosts({ take = BATCH } = {}) {
  let saved = 0;
  let cursor = 0;
  for (;;) {
    const items = await prisma.orderItem.findMany({
      where: { id: { gt: cursor }, cost: null, productId: { not: null }, order: { status: "APPROVED" } },
      select: { id: true, currency: true, variantId: true, productId: true, order: { select: { createdAt: true } }, product: { select: { cost: true, currency: true } } },
      orderBy: { id: "asc" },
      take,
    });
    if (!items.length) break;
    cursor = items[items.length - 1].id;
    const variantIds = [...new Set(items.map((i) => i.variantId).filter(Boolean))];
    const variants = variantIds.length ? await prisma.productVariant.findMany({ where: { id: { in: variantIds } }, select: { id: true, cost: true } }) : [];
    const variantCost = new Map(variants.map((v) => [v.id, v.cost]));
    // Compras de esos productos, para saber cuánto costaban el día de cada pedido
    const bought = await prisma.purchaseItem.findMany({
      where: { productId: { in: [...new Set(items.map((i) => i.productId))] }, prevCost: { not: null } },
      select: { productId: true, prevCost: true, purchase: { select: { createdAt: true } } },
    });
    const purchasesOf = new Map();
    for (const b of bought) {
      if (!purchasesOf.has(b.productId)) purchasesOf.set(b.productId, []);
      purchasesOf.get(b.productId).push({ prevCost: b.prevCost, at: b.purchase.createdAt });
    }
    for (const item of items) {
      const own = item.variantId ? variantCost.get(item.variantId) ?? null : null; // costo propio de la variante
      // Sin costo propio de variante: el del producto aquel día si una compra posterior lo cambió
      const then = own == null && item.product ? costAtDate(purchasesOf.get(item.productId), item.order.createdAt) : null;
      const cost = costToFreeze(then != null ? { ...item, product: { ...item.product, cost: then } } : item, own);
      if (cost == null) continue;
      // cost: null en el where: si alguien lo editó recién en "Modificar pedido", gana lo que puso.
      const r = await prisma.orderItem.updateMany({ where: { id: item.id, cost: null }, data: { cost } });
      saved += r.count;
    }
    if (items.length < take) break;
  }
  return saved;
}

module.exports = { costToFreeze, costAtDate, freezeApprovedCosts };
