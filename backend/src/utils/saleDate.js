// Fecha y hora de una venta cargada o modificada a mano (14/12/2026, el dueño, en "Nueva venta manual": "agregame
// el campo de fecha, y al editar venta también"; después: "falta la hora").
//
// La fecha de un pedido es su createdAt: con esa lo cuentan el Dashboard, las estadísticas y Analíticas (días en
// hora argentina, ver arDates.js) y con esa se busca el costo del día (orderCost.service.js). Se eligen el DÍA y,
// si se quiere, la HORA; lo que no se elige sale de keepTimeOf (al cargar la venta: ahora; al modificarla: lo que
// ya tenía). Nunca en el futuro. Argentina no tiene horario de verano: -03:00 fijo.

const { isDay } = require("./arDates");

const AR_MS = 3 * 3600 * 1000;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** "YYYY-MM-DDTHH:MM:SS.mmm" de un momento, en hora argentina. */
const arIso = (d) => new Date(new Date(d).getTime() - AR_MS).toISOString().slice(0, 23);
/** "YYYY-MM-DD" del día en Argentina de un momento. */
const arDayOf = (d) => arIso(d).slice(0, 10);
const empty = (v) => v === undefined || v === null || v === "";

/**
 * day: "YYYY-MM-DD"; time: "HH:MM" (hora argentina). Vacíos = no se cambian. Devuelve { date } (Date a guardar
 * en createdAt, o null si no hay que tocarla: no vino nada o es lo mismo que ya tiene) o { error } con el texto
 * para el panel.
 */
function saleDateFrom(day, { time = null, keepTimeOf = null, now = new Date() } = {}) {
  if (empty(day) && empty(time)) return { date: null };
  if (!empty(day)) {
    const valid = isDay(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) && new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
    if (!valid || day < "2020-01-01") return { error: "La fecha de la venta no es válida" };
    if (day > arDayOf(now)) return { error: "La fecha de la venta no puede ser de un día que todavía no llegó" };
  }
  if (!empty(time) && !TIME.test(time)) return { error: "La hora de la venta no es válida" };
  const keep = arIso(keepTimeOf ? new Date(keepTimeOf) : now);
  const d = empty(day) ? keep.slice(0, 10) : day;
  if (d === keep.slice(0, 10) && (empty(time) || time === keep.slice(11, 16))) return { date: null };
  const date = new Date(`${d}T${empty(time) ? keep.slice(11, 23) : `${time}:00.000`}-03:00`);
  if (date > now) {
    // Una hora elegida que todavía no llegó se avisa; si la hora es la que ya tenía, queda ahora
    if (!empty(time)) return { error: "La hora de la venta todavía no llegó" };
    return { date: now };
  }
  return { date };
}

module.exports = { saleDateFrom, arDayOf };
