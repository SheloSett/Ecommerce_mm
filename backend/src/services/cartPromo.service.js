// Qué descuento por monto (model CartPromo) le toca a un pedido. Las reglas del cálculo están en
// utils/cartPromo.js; acá se leen las promos vigentes de la base y se resuelve qué productos entran.
//
// Lo usan el checkout (createOrder, siempre), la venta manual (si el vendedor tildó "Aplicar promo") y
// "Modificar pedido" (si se la agrega a un pedido que no la tenía).

const prisma = require("../lib/prisma"); // cliente único (ver lib/prisma.js)
const { promoAppliesTo, promoForCustomer, bestPromoForItems, promoSnapshot } = require("../utils/cartPromo");
const { loadFlatCategories, collectDescendantIds } = require("../utils/categoryTree");
const { reportError } = require("./errorAlerts.service");

// Qué productos entran en una promo (24/11/2026): los elegidos sueltos más los de las categorías elegidas
// y sus subcategorías. Devuelve { ids, label }: ids = lista de ids de producto, o null si la promo es para
// todos (sin categorías ni productos elegidos); label = cómo se le cuenta al cliente ("En Audio y Cables",
// "En productos seleccionados"), null si es para todos. flat: la tabla de categorías (una sola lectura
// para todas las promos).
async function resolveScope(promo, flat) {
  const catIds = (promo.categoryIds || []).map(Number).filter(Number.isInteger);
  const prodIds = (promo.productIds || []).map(Number).filter(Number.isInteger);
  if (catIds.length === 0 && prodIds.length === 0) return { ids: null, label: null };

  const allCatIds = catIds.length ? collectDescendantIds(flat, catIds) : [];
  const rows = await prisma.product.findMany({
    where: {
      OR: [
        ...(prodIds.length ? [{ id: { in: prodIds } }] : []),
        ...(allCatIds.length ? [{ categories: { some: { id: { in: allCatIds } } } }] : []),
      ],
    },
    select: { id: true },
  });

  const names = flat.filter((c) => catIds.includes(c.id)).map((c) => c.name);
  let label = "En productos seleccionados";
  if (names.length > 0 && names.length <= 3) {
    const cats = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]}`;
    label = prodIds.length ? `En ${cats} y otros productos seleccionados` : `En ${cats}`;
  }
  return { ids: rows.map((r) => r.id), label };
}

// Promos prendidas y dentro de su rango de fechas, cada una con eligibleProductIds (null = todos) y
// scopeLabel.
// Si no se pueden leer las promos (o las categorías que necesitan), tira PromosUnavailableError: el que
// llama responde "probá de nuevo" en vez de seguir como si no hubiera promo (01/12/2026).
// Antes: se seguía SIN promo ("un problema con la promo nunca puede frenar una venta"): el pedido y el
// pago de Mercado Pago salían por el total completo aunque el carrito hubiera mostrado el descuento, sin
// ningún aviso; y en el panel decía "no llega al monto de ninguna promo vigente", que no era verdad.
// Una promo puntual cuyos productos no se pudieron resolver se sigue dejando afuera (nunca se descuenta
// de más, y un dato roto de una promo no frena todas las ventas), pero ahora avisa por email.
class PromosUnavailableError extends Error {
  constructor(cause) {
    super("No pudimos calcular las promociones vigentes. Probá de nuevo en un momento.");
    this.code = "PROMOS_UNAVAILABLE";
    this.cause = cause;
  }
}

async function livePromos(now = new Date()) {
  let promos;
  try {
    promos = await prisma.cartPromo.findMany({
      where:   { active: true, startsAt: { lte: now }, endsAt: { gt: now } },
      orderBy: { startsAt: "desc" },
    });
  } catch (err) {
    console.error("[promo] no se pudieron leer las promos vigentes:", err.message);
    // Antes: return [];
    throw new PromosUnavailableError(err);
  }
  const scoped = promos.some((p) => (p.categoryIds || []).length || (p.productIds || []).length);
  let flat = [];
  if (scoped) {
    try { flat = await loadFlatCategories(prisma); } catch (err) {
      console.error("[promo] no se pudieron leer las categorías:", err.message);
      // Antes: seguía solo con las promos de todo el catálogo (las de categorías o productos, afuera)
      throw new PromosUnavailableError(err);
    }
  }
  const out = [];
  for (const p of promos) {
    try {
      const { ids, label } = await resolveScope(p, flat);
      out.push({ ...p, eligibleProductIds: ids, scopeLabel: label });
    } catch (err) {
      console.error(`[promo] no se pudieron resolver los productos de la promo ${p.id}:`, err.message);
      reportError("Promos", `La promo "${p.name || p.id}" quedó afuera: no se pudieron resolver sus productos`, err.message);
    }
  }
  return out;
}

// La promo de un pedido: entre las vigentes para ese tipo de cliente, la que más % da con lo que el pedido
// tiene de los productos de cada una (en pesos). Devuelve { id, rule } para guardar en promoId /
// promoRule, o null si ninguna llega a su primer escalón (así un pedido chico no queda marcado con una
// promo del 0%). Antes: bestPromoFor(promos, sumItems(items, "ARS")), con todo el pedido.
async function promoForOrder({ customerType, items, now = new Date() }) {
  // Antes: sin el .map. Ahora cada promo con los escalones de ese tipo de cliente (un mayorista, los de
  // mayoristas si la promo los tiene): son los que quedan guardados en promoRule.
  const promos = (await livePromos(now))
    .filter((p) => promoAppliesTo(p, customerType))
    .map((p) => promoForCustomer(p, customerType));
  const best = bestPromoForItems(promos, items);
  return best ? { id: best.promo.id, rule: promoSnapshot(best.promo) } : null;
}

module.exports = { livePromos, promoForOrder, resolveScope, PromosUnavailableError };
