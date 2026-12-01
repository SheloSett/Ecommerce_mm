import { test } from "node:test";
import assert from "node:assert/strict";
import { plainToHtml } from "./plainToHtml.js";

test("párrafos, renglones seguidos y listas de guiones", () => {
  const html = plainToHtml("Parlante portátil.\nSuena fuerte.\n\nCARACTERÍSTICAS:\n- Bluetooth 5.0\n- Batería 1200 mAh\n\nCONTENIDO:\n- Cable USB");
  assert.equal(html,
    "<p>Parlante portátil.<br>Suena fuerte.</p><p>CARACTERÍSTICAS:</p><ul><li>Bluetooth 5.0</li><li>Batería 1200 mAh</li></ul>"
    + "<p>CONTENIDO:</p><ul><li>Cable USB</li></ul>");
});

test("escapa el HTML del texto", () => {
  assert.equal(plainToHtml("<script>alert(1)</script> & \"x\""), "<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;x&quot;</p>");
});

test("vacío", () => {
  assert.equal(plainToHtml(""), "");
  assert.equal(plainToHtml(null), "");
});
