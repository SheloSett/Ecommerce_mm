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

test("nunca en el futuro ni una fecha inválida", () => {
  assert.match(saleDateFrom("2026-12-15", { now }).error, /todavía no llegó/);
  assert.match(saleDateFrom("2026-02-30", { now }).error, /no es válida/);
  assert.match(saleDateFrom("14/12/2026", { now }).error, /no es válida/);
  assert.match(saleDateFrom("2019-12-31", { now }).error, /no es válida/);
});
