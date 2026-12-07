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
// Los pedidos viejos (decisión del dueño): quedan con el costo del día en que se desplegó esto, porque el de
// aquel día no está guardado en ningún lado.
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

/** Guarda el costo de las líneas de pedidos abonados que todavía no lo tienen. Devuelve cuántas guardó. */
async function freezeApprovedCosts({ take = BATCH } = {}) {
  let saved = 0;
  let cursor = 0;
  for (;;) {
    const items = await prisma.orderItem.findMany({
      where: { id: { gt: cursor }, cost: null, productId: { not: null }, order: { status: "APPROVED" } },
      select: { id: true, currency: true, variantId: true, product: { select: { cost: true, currency: true } } },
      orderBy: { id: "asc" },
      take,
    });
    if (!items.length) break;
    cursor = items[items.length - 1].id;
    const variantIds = [...new Set(items.map((i) => i.variantId).filter(Boolean))];
    const variants = variantIds.length ? await prisma.productVariant.findMany({ where: { id: { in: variantIds } }, select: { id: true, cost: true } }) : [];
    const variantCost = new Map(variants.map((v) => [v.id, v.cost]));
    for (const item of items) {
      const cost = costToFreeze(item, item.variantId ? variantCost.get(item.variantId) ?? null : null);
      if (cost == null) continue;
      // cost: null en el where: si alguien lo editó recién en "Modificar pedido", gana lo que puso.
      const r = await prisma.orderItem.updateMany({ where: { id: item.id, cost: null }, data: { cost } });
      saved += r.count;
    }
    if (items.length < take) break;
  }
  return saved;
}

module.exports = { costToFreeze, freezeApprovedCosts };
