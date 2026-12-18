// Las respuestas 502/504 salen como 503 para que Cloudflare no les borre el texto (18/12/2026).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { noGatewayStatus } = require("../src/middleware/noGatewayStatus.middleware");

function fakeRes() {
  const res = { code: 200, body: null };
  res.status = (c) => { res.code = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

test("502 y 504 salen como 503 con el mismo texto; los demás códigos no cambian", () => {
  for (const [code, out] of [[502, 503], [504, 503], [503, 503], [500, 500], [400, 400], [409, 409], [429, 429], [200, 200]]) {
    const res = fakeRes();
    let called = false;
    noGatewayStatus({}, res, () => { called = true; });
    assert.equal(called, true);
    res.status(code).json({ error: "No se pudieron consultar los precios: Mercado Libre respondió 500" });
    assert.equal(res.code, out, `código ${code}`);
    assert.equal(res.body.error, "No se pudieron consultar los precios: Mercado Libre respondió 500");
  }
});
