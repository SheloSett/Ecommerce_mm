// Recalcula el costo guardado de los pedidos viejos con lo que anotó Compras (07/12/2026).
//
// Para qué: el primer despliegue del "costo guardado en cada pedido" congeló los pedidos abonados con el costo
// de ESE día. Después se agregó recuperar el costo de aquel día desde Compras (ver
// src/services/orderCost.service.js, costAtDate). Este script corrige los que ya habían quedado congelados.
//
// Qué toca: solo líneas de pedidos abonados cuyo costo guardado es IGUAL al costo de hoy del catálogo (o sea,
// las que congeló el sistema, no las editadas a mano con otro valor) y para las que Compras dice que aquel día
// el producto costaba otra cosa. Las variantes con costo propio no se tocan.
//
// Uso, desde ~/Ecommerce_mm en el VPS:
//   docker exec igwtstore_backend node scripts/recalcular-costos-pedidos.js            (solo muestra)
//   docker exec igwtstore_backend node scripts/recalcular-costos-pedidos.js --aplicar  (guarda)
const prisma = require("../src/lib/prisma");
const { costAtDate } = require("../src/services/orderCost.service");

(async () => {
  const apply = process.argv.includes("--aplicar");
  const items = await prisma.orderItem.findMany({
    where: { cost: { not: null }, productId: { not: null }, order: { status: "APPROVED" } },
    select: { id: true, cost: true, quantity: true, currency: true, variantId: true, productId: true, orderId: true,
      order: { select: { createdAt: true } }, product: { select: { name: true, cost: true, currency: true } } },
  });
  const variantIds = [...new Set(items.map((i) => i.variantId).filter(Boolean))];
  const variants = variantIds.length ? await prisma.productVariant.findMany({ where: { id: { in: variantIds } }, select: { id: true, cost: true } }) : [];
  const ownCost = new Map(variants.map((v) => [v.id, v.cost]));
  const bought = await prisma.purchaseItem.findMany({ where: { productId: { not: null }, prevCost: { not: null } }, select: { productId: true, prevCost: true, purchase: { select: { createdAt: true } } } });
  const purchasesOf = new Map();
  for (const b of bought) {
    if (!purchasesOf.has(b.productId)) purchasesOf.set(b.productId, []);
    purchasesOf.get(b.productId).push({ prevCost: b.prevCost, at: b.purchase.createdAt });
  }
  let changed = 0;
  let before = 0;
  let after = 0;
  for (const it of items) {
    if (!it.product || (it.product.currency || "ARS") !== it.currency) continue;
    if (it.variantId && ownCost.get(it.variantId) != null) continue; // costo propio de la variante
    if (it.cost !== it.product.cost) continue;                       // editado a mano (o ya recuperado)
    const then = costAtDate(purchasesOf.get(it.productId), it.order.createdAt);
    if (then == null || then === it.cost) continue;
    changed++;
    before += it.cost * it.quantity;
    after += then * it.quantity;
    if (changed <= 15) console.log(`Pedido #${it.orderId} · ${it.product.name.slice(0, 40)} · ${it.quantity} u.: costo ${it.cost} -> ${then}`);
    if (apply) await prisma.orderItem.update({ where: { id: it.id }, data: { cost: then } });
  }
  console.log(`${changed} línea(s) ${apply ? "corregidas" : "para corregir"}. Costo total de esas líneas: ${Math.round(before)} -> ${Math.round(after)} (la ganancia ${after < before ? "sube" : "baja"} ${Math.abs(Math.round(before - after))}).`);
  if (!apply && changed) console.log("No se guardó nada. Para guardar, agregá --aplicar.");
  await prisma.$disconnect();
})().catch((err) => { console.error(err); process.exit(1); });
