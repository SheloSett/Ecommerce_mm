// Tests de utils/mlInbox.js (preguntas y mensajes de Mercado Libre, 09/12/2026). Correr con: npm test (en frontend)
import { test } from "node:test";
import assert from "node:assert/strict";
import { ago, partView, claimTurn, senderLabel, tabFrom, chars, packOf, claimStage } from "./mlInbox.js";

const NOW = new Date("2026-12-09T15:00:00Z");

test("cuánto hace", () => {
  assert.equal(ago("2026-12-09T14:59:40Z", NOW), "recién");
  assert.equal(ago("2026-12-09T14:55:00Z", NOW), "hace 5 min");
  assert.equal(ago("2026-12-09T12:00:00Z", NOW), "hace 3 h");
  assert.equal(ago("2026-12-08T15:00:00Z", NOW), "hace 1 día");
  assert.equal(ago("2026-12-06T15:00:00Z", NOW), "hace 3 días");
  assert.equal(ago(null, NOW), "");
});

test("una parte que no se pudo consultar nunca se muestra como 'no hay'", () => {
  assert.equal(partView(undefined).state, "loading");
  assert.equal(partView({ at: null, ok: null, items: null }).state, "loading");
  const failed = partView({ ok: false, error: "Mercado Libre no respondió", items: null });
  assert.equal(failed.state, "error");
  assert.equal(failed.error, "Mercado Libre no respondió");
  const empty = partView({ ok: true, items: [], at: "x" });
  assert.equal(empty.state, "ok");
  assert.equal(empty.stale, false);
  const stale = partView({ ok: false, error: "corte", items: [{ id: 1 }], at: "x" });
  assert.equal(stale.state, "ok");
  assert.equal(stale.stale, true);
  assert.equal(stale.error, "corte");
  assert.equal(stale.items.length, 1);
});

test("reclamos: etapa, a quién le toca y quién escribió", () => {
  assert.equal(claimStage("dispute"), "En mediación: interviene Mercado Libre");
  assert.equal(claimStage("raro"), "Reclamo");
  assert.equal(claimTurn("seller").text, "Te toca a vos");
  assert.equal(claimTurn("complainant").text, "Espera respuesta del comprador");
  assert.equal(claimTurn("mediator").tone, "amber");
  assert.equal(claimTurn(null), null);
  assert.equal(senderLabel("complainant"), "Comprador");
  assert.equal(senderLabel("respondent"), "Vos");
});

test("la pestaña sale de la dirección", () => {
  assert.equal(tabFrom("?tab=mensajes"), "mensajes");
  assert.equal(tabFrom("?tab=reclamos"), "reclamos");
  assert.equal(tabFrom("?tab=otra"), "preguntas");
  assert.equal(tabFrom(""), "preguntas");
});

test("caracteres y carrito de la venta", () => {
  assert.deepEqual(chars("  hola  ", 350), { count: 4, left: 346, over: false });
  assert.equal(chars("a".repeat(351), 350).over, true);
  assert.equal(packOf({ packId: "2000000000000001", orderId: "2000000000000002" }), "2000000000000001");
  assert.equal(packOf({ packId: null, orderId: "2000000000000002" }), "2000000000000002");
  assert.equal(packOf(null), null);
});
