// Tests de pasar a mayúsculas sin mover el cursor. Correr con: npm test (desde frontend/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { upperKeepingCursor } from "./upperInput.js";

// Un campo de texto mínimo: valor y cursor
function field(value, start, end = start) {
  return {
    value, selectionStart: start, selectionEnd: end, ranges: [],
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; this.ranges.push([s, e]); },
  };
}

test("escribir una minúscula en el medio: mayúsculas y el cursor queda donde estaba", () => {
  const el = field("PACK_X20_xCAB", 10); // se escribió la «x» después de PACK_X20_
  assert.equal(upperKeepingCursor(el), "PACK_X20_XCAB");
  assert.equal(el.value, "PACK_X20_XCAB");
  assert.deepEqual([el.selectionStart, el.selectionEnd], [10, 10]);
});

test("si ya está en mayúsculas no toca nada", () => {
  const el = field("GP178", 2);
  assert.equal(upperKeepingCursor(el), "GP178");
  assert.deepEqual(el.ranges, []);
});

test("con una parte marcada, la marca queda", () => {
  const el = field("abc", 1, 3);
  assert.equal(upperKeepingCursor(el), "ABC");
  assert.deepEqual([el.selectionStart, el.selectionEnd], [1, 3]);
});

test("si cambia el largo no inventa un cursor", () => {
  const el = field("straße", 6);
  assert.equal(upperKeepingCursor(el), "STRASSE");
  assert.deepEqual(el.ranges, []);
});
