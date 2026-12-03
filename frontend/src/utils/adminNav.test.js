import { test } from "node:test";
import assert from "node:assert/strict";
import { sectionActive, subItemActive, catalogReturn } from "./adminNav.js";

const products = { path: "/admin/productos", subItems: [
  { tab: "" }, { href: "/admin/publicador" }, { href: "/admin/publicador/mayoristas" },
] };
test("el catálogo y las fichas mantienen abierta la sección Productos", () => {
  for (const path of ["/admin/productos", "/admin/productos/12", "/admin/publicador", "/admin/publicador/mayoristas", "/admin/publicador/ficha-1"]) {
    assert.equal(sectionActive(products, path), true, path);
  }
  assert.equal(sectionActive(products, "/admin/publicador-otro"), false);
  assert.equal(sectionActive({ path: "/admin" }, "/admin/publicador"), false);
});
test("sólo se marca el submenú más específico, sin confundir fichas y mayoristas", () => {
  const active = (path) => products.subItems.map((s) => subItemActive(products, s, path));
  assert.deepEqual(active("/admin/publicador/mayoristas"), [false, false, true]);
  assert.deepEqual(active("/admin/publicador/ficha-1"), [false, true, false]);
  assert.deepEqual(active("/admin/productos"), [true, false, false]);
  assert.deepEqual(active("/admin/ordenes"), [false, false, false]);
});
test("volver al catálogo conserva filtros y página y no acepta destinos ajenos", () => {
  const base = "/admin/publicador/mayoristas";
  assert.equal(catalogReturn(base + "?q=balanza&pagina=2&vista=lista"), base + "?q=balanza&pagina=2&vista=lista");
  for (const value of [null, "https://otro.test", "/admin/publicador/mayoristas-otro", "/admin/ordenes"]) assert.equal(catalogReturn(value), base);
});
