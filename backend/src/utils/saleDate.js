// Fecha de una venta cargada o modificada a mano (14/12/2026, el dueño, en "Nueva venta manual": "agregame el
// campo de fecha, y al editar venta también").
//
// La fecha de un pedido es su createdAt: con esa lo cuentan el Dashboard, las estadísticas y Analíticas (días en
// hora argentina, ver arDates.js) y con esa se busca el costo del día (orderCost.service.js). Se elige el DÍA; la
// hora es la de keepTimeOf (al cargar la venta: ahora; al modificarla: la que ya tenía), así dentro del día el
// orden queda natural. Nunca en el futuro. Argentina no tiene horario de verano: -03:00 fijo.

const { isDay } = require("./arDates");

const AR_MS = 3 * 3600 * 1000;
/** "YYYY-MM-DD" del día en Argentina de un momento. */
const arDayOf = (d) => new Date(new Date(d).getTime() - AR_MS).toISOString().slice(0, 10);

/**
 * day: "YYYY-MM-DD" (vacío o ausente = no cambia). Devuelve { date } (Date a guardar en createdAt, o null si no
 * hay que tocarla: vino vacía o es el mismo día que ya tiene) o { error } con el texto para el panel.
 */
function saleDateFrom(day, { keepTimeOf = null, now = new Date() } = {}) {
  if (day === undefined || day === null || day === "") return { date: null };
  const valid = isDay(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) && new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
  if (!valid || day < "2020-01-01") return { error: "La fecha de la venta no es válida" };
  if (day > arDayOf(now)) return { error: "La fecha de la venta no puede ser de un día que todavía no llegó" };
  const keep = keepTimeOf ? new Date(keepTimeOf) : now;
  if (day === arDayOf(keep)) return { date: null };
  const time = new Date(keep.getTime() - AR_MS).toISOString().slice(11, 23);
  const date = new Date(`${day}T${time}-03:00`);
  return { date: date > now ? now : date };
}

module.exports = { saleDateFrom, arDayOf };
