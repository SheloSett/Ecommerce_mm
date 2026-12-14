// Fecha de una venta cargada o modificada a mano (14/12/2026). Correr con: npm test
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { saleDateFrom, arDayOf } = require("../src/utils/saleDate");

// 14/12/2026 15:30 en Argentina
const now = new Date("2026-12-14T15:30:00-03:00");

test("vacía o el mismo día: no se toca", () => {
  assert.deepEqual(saleDateFrom(undefined, { now }), { date: null });
  assert.deepEqual(saleDateFrom("", { now }), { date: null });
  assert.deepEqual(saleDateFrom("2026-12-14", { now }), { date: null });
  assert.deepEqual(saleDateFrom("2026-12-10", { keepTimeOf: "2026-12-10T22:00:00-03:00", now }), { date: null });
});

test("otro día: ese día a la misma hora (la de ahora al cargarla, la que tenía al modificarla)", () => {
  assert.equal(saleDateFrom("2026-12-10", { now }).date.toISOString(), new Date("2026-12-10T15:30:00-03:00").toISOString());
  // Una venta de las 22:00 del 10/12 (en UTC ya es 11/12) pasada al 8/12 queda a las 22:00 del 8/12
  assert.equal(saleDateFrom("2026-12-08", { keepTimeOf: new Date("2026-12-10T22:00:00-03:00"), now }).date.toISOString(), new Date("2026-12-08T22:00:00-03:00").toISOString());
  assert.equal(arDayOf(new Date("2026-12-11T01:00:00Z")), "2026-12-10");
});

test("pasada a hoy con una hora que todavía no llegó: queda ahora", () => {
  assert.equal(saleDateFrom("2026-12-14", { keepTimeOf: new Date("2026-12-10T20:00:00-03:00"), now }).date.toISOString(), now.toISOString());
});

test("con hora (14/12/2026, «falta la hora»): ese día a esa hora, en hora argentina", () => {
  assert.equal(saleDateFrom("2026-12-10", { time: "09:05", now }).date.toISOString(), new Date("2026-12-10T09:05:00-03:00").toISOString());
  // Solo la hora, hoy
  assert.equal(saleDateFrom("", { time: "10:00", now }).date.toISOString(), new Date("2026-12-14T10:00:00-03:00").toISOString());
  // Al modificar: solo la hora, el día queda; la misma hora que tenía no cambia nada
  const keepTimeOf = new Date("2026-12-10T22:15:30-03:00");
  assert.equal(saleDateFrom("2026-12-10", { time: "08:00", keepTimeOf, now }).date.toISOString(), new Date("2026-12-10T08:00:00-03:00").toISOString());
  assert.deepEqual(saleDateFrom("2026-12-10", { time: "22:15", keepTimeOf, now }), { date: null });
  // 23:30 de un día: en UTC ya es el siguiente, pero el día que cuenta es el elegido
  assert.equal(arDayOf(saleDateFrom("2026-12-12", { time: "23:30", now }).date), "2026-12-12");
});

test("una hora que todavía no llegó o mal escrita se rechaza", () => {
  assert.match(saleDateFrom("2026-12-14", { time: "18:00", now }).error, /todavía no llegó/);
  assert.match(saleDateFrom("2026-12-10", { time: "25:00", now }).error, /hora de la venta no es válida/);
  assert.match(saleDateFrom("2026-12-10", { time: "9:5", now }).error, /hora de la venta no es válida/);
});

test("nunca en el futuro ni una fecha inválida", () => {
  assert.match(saleDateFrom("2026-12-15", { now }).error, /todavía no llegó/);
  assert.match(saleDateFrom("2026-02-30", { now }).error, /no es válida/);
  assert.match(saleDateFrom("14/12/2026", { now }).error, /no es válida/);
  assert.match(saleDateFrom("2019-12-31", { now }).error, /no es válida/);
});
