// Gasto del envío Flex de las ventas de Mercado Libre (14/12/2026). Pedido del dueño: «en los gastos de los pedidos
// de Mercado Libre Flex hay que agregar el gasto de envío, nosotros los tenemos cargados por zona». En Flex el paquete
// lo lleva la moto de la tienda: lo que entra por el envío ya está en «te deja ML» (lo que pagó el comprador o la
// bonificación de Mercado Libre), pero lo que se le paga a la moto no se restaba y la ganancia salía de más.
//
// El gasto sale de los precios por zona de Configuración → Envíos, con la zona de la dirección de la venta: la misma
// cuenta que el checkout de la web (utils/motoShipping.motoZone), aunque el envío en moto esté apagado en la tienda.
// Se guarda en la venta (ml_sales.delivery) el día que se calcula, como el costo del producto: si después cambian los
// precios, las ventas ya calculadas no cambian. Si no se puede saber la zona, queda anotado por qué ({ error }) y la
// ganancia de esa venta no se calcula (nunca se guarda 0); en el detalle de la venta se elige la zona a mano.
// En un paquete el envío es uno solo: el gasto va en una sola venta, igual que lo que entra por el envío (mlSales).
const prisma = require("../../lib/prisma");
const { motoZone, normalizeName } = require("../../utils/motoShipping");
const { loadMotoConfig } = require("../shipping.service");
const { lookupPartidos } = require("../partidoLookup.service");
const { cancelledBefore } = require("./mlReturnRules"); // cancelada antes de salir: la moto no fue (14/12/2026)

const FLEX = "self_service";
const RETRY_MS = 6 * 60 * 60 * 1000; // una zona que no se pudo saber se vuelve a probar (la dirección o las zonas pueden cambiar)
const PER_PASS = 40;
const round = (n) => Math.round(n * 100) / 100;

const isFlex = (sale) => sale?.shipping?.logisticType === FLEX;

// Provincia: Mercado Libre da el código ISO (AR-C, AR-B), que es la misma letra que usa el formulario de la web.
// Las ventas guardadas antes del 14/12/2026 solo tienen el nombre.
function provinceOf(stateId, stateName) {
  const m = String(stateId || "").match(/^AR-([A-Z])$/);
  if (m) return m[1];
  const n = normalizeName(stateName);
  if (!n) return null;
  if (["capital federal", "caba", "ciudad autonoma de buenos aires", "ciudad de buenos aires"].includes(n)) return "C";
  if (n === "buenos aires" || n === "provincia de buenos aires") return "B";
  return "?"; // otra provincia: la moto no llega (motoZone lo dice)
}

/**
 * La dirección de entrega de una venta, en el formato de motoZone: { postalCode, provinceCode, city, neighborhood }.
 * Desde el 14/12/2026 el envío guarda las partes (zip, stateId, city…). Las ventas anteriores tienen solo el texto que
 * arma mlSales.shippingFromShipment: «calle 123 · Barrio, Ciudad, Provincia · CP 1234».
 */
function flexAddress(shipping) {
  if (!shipping || typeof shipping !== "object") return null;
  if (shipping.zip || shipping.city || shipping.stateId) {
    return { postalCode: shipping.zip || "", provinceCode: provinceOf(shipping.stateId, shipping.stateName), city: shipping.city || "", neighborhood: shipping.neighborhood || "" };
  }
  const parts = String(shipping.address || "").split(" · ").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const cpAt = parts.findIndex((p) => /^CP\s+\S+$/.test(p));
  const postalCode = cpAt >= 0 ? parts[cpAt].replace(/^CP\s+/, "") : "";
  const placeText = cpAt > 0 ? parts[cpAt - 1] : cpAt === 0 ? "" : parts[parts.length - 1];
  const place = placeText.split(",").map((p) => p.trim()).filter(Boolean);
  if (!place.length && !postalCode) return null;
  const stateName = place.length >= 2 ? place[place.length - 1] : "";
  const city = place.length >= 2 ? place[place.length - 2] : place[0] || "";
  const neighborhood = place.length >= 3 ? place[0] : "";
  return { postalCode, provinceCode: provinceOf(null, stateName), city, neighborhood };
}

/**
 * El gasto de la moto para una venta Flex: { zoneId, zoneName, price, review } o { error }. null si no es Flex.
 * lookup: la búsqueda de partido (red) para una localidad que no está en la base, como en el checkout.
 */
async function deliveryFor(sale, config, { lookup = lookupPartidos } = {}) {
  if (!isFlex(sale)) return null;
  const addr = flexAddress(sale.shipping);
  if (!addr) return { error: "La venta no tiene la dirección de entrega" };
  const tryCity = async (city) => {
    const a = { postalCode: addr.postalCode, provinceCode: addr.provinceCode, city };
    let z = motoZone(config, a);
    if (z.needsLookup) {
      const found = await lookup(city).catch(() => null);
      // null = la búsqueda falló (sin conexión, o muchas a la vez): no es lo mismo que "la moto no llega"
      if (found == null) return { available: false, message: `no se pudo buscar «${city}» en el mapa (se vuelve a probar sola en unas horas)` };
      z = motoZone(config, a, { lookedUp: found });
    }
    return z;
  };
  let z = await tryCity(addr.city);
  // Mercado Libre a veces pone el partido en la ciudad y la localidad en el barrio (o al revés): se prueba el otro
  if (!z.available && addr.neighborhood && addr.neighborhood !== addr.city) {
    const other = await tryCity(addr.neighborhood);
    if (other.available) z = other;
  }
  if (!z.available) return { error: z.message || "No se pudo saber la zona" };
  return { zoneId: z.zoneId, zoneName: z.zoneName, price: round(z.price), review: !!z.reviewCity };
}

/**
 * Calcula y guarda el gasto de las ventas Flex que todavía no lo tienen (y reintenta las que no se pudieron, cada
 * RETRY_MS). Lo llama la carga de ventas (mlSales.sync). No lanza: una falla queda en el log y se reintenta.
 */
async function freezeDeliveries(now = new Date(), { lookup = lookupPartidos, limit = PER_PASS } = {}) {
  try {
    const rows = await prisma.mlSale.findMany({
      // Desde el 14/12/2026 también las canceladas después de salir (devueltas): la moto fue igual. Antes: status not cancelled.
      where: { shippingId: { not: null } },
      select: { orderId: true, status: true, shippingId: true, shipping: true, delivery: true },
      orderBy: { dateCreated: "desc" }, take: 3000,
    });
    const due = rows.filter((s) => isFlex(s) && !cancelledBefore(s) && (!s.delivery || (s.delivery.error && !s.delivery.manual
      && (!s.delivery.at || now.getTime() - new Date(s.delivery.at).getTime() > RETRY_MS)))).slice(0, limit);
    if (!due.length) return 0;
    const config = await loadMotoConfig();
    let saved = 0;
    for (const s of due) {
      const d = await deliveryFor(s, config, { lookup });
      if (!d) continue;
      // Si entre medio (la búsqueda de partido puede tardar) alguien la eligió a mano, no se pisa
      const fresh = await prisma.mlSale.findUnique({ where: { orderId: s.orderId }, select: { delivery: true } });
      if (fresh?.delivery?.manual) continue;
      await prisma.mlSale.update({ where: { orderId: s.orderId }, data: { delivery: { ...d, at: now.toISOString() } } });
      saved++;
    }
    return saved;
  } catch (err) {
    console.error("[mercadolibre] gasto del envío Flex:", err.message);
    return 0;
  }
}

/** Una venta: si es Flex y todavía no tiene el gasto, lo calcula y lo guarda (al abrir el detalle). Devuelve el gasto. */
async function fillOne(sale, now = new Date(), opts = {}) {
  if (!isFlex(sale) || cancelledBefore(sale) || sale.delivery) return sale.delivery ?? null;
  const d = await deliveryFor(sale, await loadMotoConfig(), opts);
  if (!d) return null;
  const delivery = { ...d, at: now.toISOString() };
  await prisma.mlSale.update({ where: { orderId: sale.orderId }, data: { delivery } });
  return delivery;
}

/** Las zonas para elegir a mano en el detalle de la venta: [{ id, name, price }]. */
async function zones() {
  const config = await loadMotoConfig();
  return (config.zones || []).map((z) => ({ id: String(z.id), name: String(z.name), price: round(Number(z.price) || 0) }));
}

/**
 * Elegir a mano el gasto de la moto de una venta Flex (la zona no se pudo saber, o salió mal). zoneId: una zona de
 * Configuración → Envíos, o "none" = sin gasto (por ejemplo, la llevó alguien de la tienda). Queda quién lo eligió.
 */
async function setDelivery(orderId, zoneId, actor, now = new Date()) {
  const sale = await prisma.mlSale.findUnique({ where: { orderId: String(orderId || "") } });
  if (!sale) return { ok: false, status: 404, error: "No existe esa venta" };
  if (!isFlex(sale)) return { ok: false, status: 400, error: "Esta venta no es Flex: el envío lo hace Mercado Libre" };
  let delivery;
  if (zoneId === "none") delivery = { zoneId: null, zoneName: "Sin gasto", price: 0 };
  else {
    const zone = (await zones()).find((z) => z.id === String(zoneId));
    if (!zone) return { ok: false, status: 400, error: "Esa zona no existe: revisá Configuración → Envíos" };
    delivery = { zoneId: zone.id, zoneName: zone.name, price: zone.price };
  }
  delivery = { ...delivery, review: false, manual: true, by: String(actor || "el panel").slice(0, 120), at: now.toISOString() };
  await prisma.mlSale.update({ where: { orderId: sale.orderId }, data: { delivery } });
  return { ok: true, delivery };
}

/** El gasto que se resta de la ganancia de una venta: número, 0 si no corresponde, o null si falta saberlo. */
function deliveryCostOf(sale, { shipHere = true } = {}) {
  // Una venta cancelada después de salir (devuelta) cuenta la moto: fue a entregarla. Antes: cualquier cancelada, 0.
  if (!isFlex(sale) || !shipHere || cancelledBefore(sale)) return 0;
  const d = sale.delivery;
  return d && !d.error && Number.isFinite(Number(d.price)) ? round(Number(d.price)) : null;
}

module.exports = { FLEX, isFlex, provinceOf, flexAddress, deliveryFor, freezeDeliveries, fillOne, zones, setDelivery, deliveryCostOf };
