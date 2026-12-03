const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { makeFakePrisma } = require("./helpers/fakeMlDb");
let db;
const NOW = new Date("2026-12-03T14:00:00Z");
const fake = makeFakePrisma(() => db, () => NOW);
const stub = (name, value) => {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports: value };
};
stub("@prisma/client", { PrismaClient: function () { return fake; } });
stub("../src/services/errorAlerts.service", { reportError: () => {} });
const mayoristas = require("../src/services/publicador/mayoristas");
const fichas = require("../src/services/publicador/fichas");
const rules = require("../src/services/publicador/rules");
const { internalGet } = require("../src/services/ml/mlPublicadorToken");
const cfg = { publicadorKey: "x".repeat(40), publicadorHost: "panel.test", publicadorUrl: "http://internal.test:8080" };
const PHOTO = "https://res.cloudinary.com/demo/image/upload/v1/publicador/test.jpg";
const item = (extra = {}) => ({ code: "K-104", title: "DESTORNILLADOR GOLPE X6PCS", rubro: "HOGAR", price: 6141,
  bulk: 10, photo: "https://impotekno.com/fotos/K-104.jpg", ...extra });
const catalog = (extra = {}) => ({ version: 1, supplier: { id: "impotekno", discount: 0.12 },
  read_at: NOW.getTime() / 1000 - 3600, has_error: false, items: [item()], ...extra });

async function context(raw = catalog()) {
  const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: "navy" } }).png().toBuffer();
  const calls = { catalog: 0, photo: 0, upload: 0, cleanup: 0 };
  return { cfg, calls, now: () => NOW,
    getImpl: async (url, headers, options) => {
      calls.catalog++;
      assert.equal(url, "http://internal.test:8080/internal/suppliers/impotekno");
      assert.equal(headers["X-Internal-Key"], cfg.publicadorKey);
      assert.ok(options.maxBytes > 16 * 1024);
      return { ok: true, data: raw };
    },
    fetchImpl: async (url, opts) => {
      calls.photo++;
      assert.equal(url, item().photo);
      assert.equal(opts.redirect, "error");
      return new Response(png, { headers: { "Content-Type": "image/png" } });
    },
    upload: async (buffer, folder, transform) => {
      calls.upload++;
      assert.equal((await sharp(buffer).metadata()).format, "jpeg");
      assert.equal(folder, "publicador");
      assert.equal(transform.fetch_format, "jpg");
      return { secure_url: PHOTO };
    },
    removeUpload: async (url) => { assert.equal(url, PHOTO); calls.cleanup++; },
  };
}

describe("catálogo de mayoristas y borradores", () => {
  beforeEach(() => { db = { pubFicha: [], pubFoto: [], product: [], productVariant: [], movements: [] }; fichas.resetLimits(); });

  test("lee catálogo, descuenta 12 %, calcula precio y reconoce fichas existentes", async () => {
    const ctx = await context();
    db.pubFicha.push({ id: "ficha1", sku: "IMP-K-104", state: "draft" });
    db.product.push({ id: 4, sku: "IMP-K-104", name: "Existente" });
    const view = await mayoristas.catalog(ctx);
    assert.equal(view.items[0].cost, 5404.08);
    assert.equal(view.items[0].suggestedPrice, 13100);
    assert.equal(view.items[0].ficha.id, "ficha1");
    assert.equal(view.items[0].product.id, 4);
    assert.equal(view.canImport, true);
    assert.equal(ctx.calls.upload, 0);
    assert.equal(ctx.calls.photo, 0);
    assert.doesNotMatch(JSON.stringify(view), /x{40}|X-Internal-Key/);
  });

  test("importar crea sólo un borrador con foto real y sin inventar stock, marca o medidas", async () => {
    const ctx = await context();
    const out = await mayoristas.createDraft({ code: "K-104", price: 1, stock: 999, photo: "http://localhost/" }, "Ana", ctx);
    assert.equal(out.created, true);
    const f = out.ficha;
    assert.equal(f.sku, "IMP-K-104");
    assert.equal(f.state, "draft");
    assert.equal(f.data.stock, 0);
    assert.equal(f.data.price, 13100);
    assert.equal(f.data.web.cost, 5404.08);
    assert.equal(f.data.web.active, false);
    assert.equal(f.data.web.price, 0);
    assert.equal(f.data.web.wholesalePrice, 0);
    assert.equal(f.data.prep_days, 1);
    assert.equal(f.data.attributes.BRAND, undefined);
    assert.equal(f.data.attributes.MODEL, undefined);
    assert.equal(f.data.attributes.SELLER_PACKAGE_WEIGHT, undefined);
    for (const k of ["facts_verified", "photos_verified", "package_verified", "stock_verified"]) assert.equal(f.data[k], false);
    assert.equal(f.data.source.code, "K-104");
    assert.equal(f.data.source.listPrice, 6141);
    assert.equal(f.photos[0].url, PHOTO);
    assert.equal(db.supplier[0].name, "Jorgito (Impotekno)");
    assert.equal(db.product.length, 0);
    assert.equal(db.movements.length, 0);
    assert.equal(db.mlListing.length, 0);
    assert.equal(db.pubFicha[0].createdBy, "Ana");
    assert.ok(f.problems.length > 0);
  });

  test("doble clic y reintento devuelven la misma ficha, conservando los cambios del equipo", async () => {
    const ctx = await context();
    const [a, b] = await Promise.all([mayoristas.createDraft({ code: "K-104" }, "Ana", ctx), mayoristas.createDraft({ code: "K-104" }, "Beto", ctx)]);
    assert.equal(a.ficha.id, b.ficha.id);
    assert.equal(db.pubFicha.length, 1);
    assert.equal(ctx.calls.upload, 1);
    db.pubFicha[0].data.title = "Título revisado";
    const again = await mayoristas.createDraft({ code: "K-104" }, "Beto", { getImpl: () => assert.fail("no releer") });
    assert.equal(again.created, false);
    assert.equal(again.ficha.data.title, "Título revisado");
  });

  test("el vínculo de origen no se puede falsificar o perder al editar la ficha", async () => {
    const ctx = await context();
    const { ficha } = await mayoristas.createDraft({ code: "K-104" }, "Ana", ctx);
    const expected = structuredClone(ficha.data.source);
    const updated = await fichas.save(ficha.id, { version: 1, data: { ...ficha.data, source: { supplier: "otro", code: "otro" }, title: "Revisado" } }, "Ana");
    assert.deepEqual(updated.data.source, expected);
    const without = { ...updated.data }; delete without.source;
    assert.deepEqual((await fichas.save(ficha.id, { version: updated.version, data: without }, "Ana")).data.source, expected);
  });

  test("una lectura vieja, fallida o inexistente avisa y no permite importar", async () => {
    for (const raw of [catalog({ read_at: NOW.getTime() / 1000 - 90000 }), catalog({ has_error: true }), catalog({ read_at: null, items: [] })]) {
      const ctx = await context(raw);
      const view = await mayoristas.catalog(ctx);
      assert.equal(view.canImport, false);
      assert.ok(view.warning);
      await assert.rejects(mayoristas.createDraft({ code: "K-104" }, "Ana", ctx), { status: 409 });
      assert.equal(ctx.calls.upload, 0);
      assert.equal(db.pubFicha.length, 0);
    }
  });

  test("si el producto desapareció entre mostrarlo y tocar crear, no crea nada", async () => {
    const ctx = await context(catalog({ items: [] }));
    await assert.rejects(mayoristas.createDraft({ code: "K-104" }, "Ana", ctx), /ya no figura/);
    assert.equal(db.pubFicha.length, 0);
    assert.equal(ctx.calls.photo, 0);
  });

  test("errores de conexión y formato no se convierten en un catálogo vacío", async () => {
    for (const getImpl of [async () => ({ ok: false, status: 404 }), async () => { throw new Error("secreto"); }, async () => ({ ok: true, data: { items: [] } })]) {
      await assert.rejects(mayoristas.catalog({ cfg, getImpl }), (e) => e.status >= 500 && !e.message.includes("secreto"));
    }
    await assert.rejects(mayoristas.catalog({ cfg: {} }), { status: 503 });
    for (const raw of [catalog({ items: [item(), item()] }), catalog({ items: [item({ price: "6141" })] }), catalog({ read_at: Infinity })]) {
      assert.throws(() => mayoristas.parseCatalog(raw, NOW), { status: 502 });
    }
  });

  test("no visita URLs de fotos externas ni sigue redirecciones", async () => {
    for (const url of ["http://impotekno.com/fotos/a.jpg", "https://localhost/fotos/a.jpg", "https://impotekno.com.evil.test/fotos/a.jpg", "https://u:p@impotekno.com/fotos/a.jpg", "https://impotekno.com/fotos/../index.php", "https://impotekno.com/fotos/%2e%2e/a", "https://impotekno.com:8000/fotos/a.jpg"]) {
      assert.equal(mayoristas.photoUrl(url), "");
      await assert.rejects(mayoristas.downloadPhoto(url, () => assert.fail("no pedir")), { status: 502 });
    }
    const ctx = await context(catalog({ items: [item({ photo: "https://otra.test/p.jpg" })] }));
    await assert.rejects(mayoristas.createDraft({ code: "K-104" }, "Ana", ctx), /foto válida/);
    assert.equal(ctx.calls.photo, 0);
  });

  test("foto rota, descarga grande y error al subir no dejan una ficha a medias", async () => {
    const badDownload = await context();
    badDownload.fetchImpl = async () => new Response("not image", { headers: { "Content-Type": "text/html" } });
    await assert.rejects(mayoristas.createDraft({ code: "K-104" }, "Ana", badDownload), /descargar la foto/);
    const corrupt = await context();
    corrupt.fetchImpl = async () => new Response("not image", { headers: { "Content-Type": "image/jpeg" } });
    await assert.rejects(mayoristas.createDraft({ code: "K-104" }, "Ana", corrupt), /no es una foto/);
    const large = await context();
    large.fetchImpl = async () => new Response("x", { headers: { "Content-Type": "image/jpeg", "Content-Length": 9000000 } });
    await assert.rejects(mayoristas.createDraft({ code: "K-104" }, "Ana", large), /descargar la foto/);
    const upload = await context();
    upload.upload = async () => { throw new Error("secret response"); };
    await assert.rejects(mayoristas.createDraft({ code: "K-104" }, "Ana", upload), /No se pudo guardar la foto/);
    assert.equal(db.pubFicha.length, 0);
    assert.equal(db.pubFoto.length, 0);
  });

  test("si falla la transacción se retira la foto subida y se informa el error", async (t) => {
    const ctx = await context();
    t.mock.method(fake, "$transaction", async () => { throw new Error("base caída"); });
    await assert.rejects(mayoristas.createDraft({ code: "K-104" }, "Ana", ctx), /base caída/);
    assert.equal(ctx.calls.cleanup, 1);
    assert.equal(db.pubFicha.length, 0);
  });

  test("carrera entre servidores: devuelve la ficha ganadora sin duplicar foto ni cambiarla", async (t) => {
    const ctx = await context();
    t.mock.method(fake, "$transaction", async () => {
      db.pubFicha.push({ id: "11111111-2222-4333-8444-555555555555", sku: "IMP-K-104", state: "draft", data: rules.defaultData("IMP-K-104") });
      throw Object.assign(new Error("unique"), { code: "P2002" });
    });
    const result = await mayoristas.createDraft({ code: "K-104" }, "Ana", ctx);
    assert.equal(result.created, false);
    assert.equal(result.ficha.id, "11111111-2222-4333-8444-555555555555");
    assert.equal(ctx.calls.cleanup, 1);
    assert.equal(db.pubFicha.length, 1);
  });

  test("códigos distintos no colisionan al limpiar signos o acortar el SKU", () => {
    const codes = ["AB/CD", "AB-CD", "ab-cd", "a".repeat(60), "A".repeat(60), "á", "a"];
    const skus = codes.map(mayoristas.skuFor);
    assert.equal(new Set(skus).size, codes.length);
    assert.ok(skus.every((s) => rules.SKU_RE.test(s)));
    assert.equal(mayoristas.skuFor("K-104"), "IMP-K-104");
  });
});

test("el transporte interno corta respuestas excesivas sin quedar esperando", async (t) => {
  const http = require("http");
  const server = http.createServer((_req, res) => { res.write("a".repeat(100)); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const result = await internalGet(`http://127.0.0.1:${server.address().port}/`, {}, { maxBytes: 20, timeoutMs: 1000 });
  assert.equal(result.ok, false);
  assert.equal(result.kind, "bad_response");
});

test("las rutas del catálogo requieren sesión de admin y permiso de Productos", async (t) => {
  const express = require("express");
  const jwt = require("jsonwebtoken");
  process.env.JWT_SECRET = "test-mayoristas-no-production-secret";
  process.env.ENFORCE_ADMIN_PERMISSIONS = "true";
  fake.user = { findUnique: async ({ where }) => ({ role: "ADMIN", tokenVersion: 0, permissions: where.id === 1 ? ["productos"] : ["ordenes"] }) };
  fake.customer = { findUnique: async () => ({ tokenVersion: 0, status: "APPROVED", type: "MINORISTA" }) };
  let calls = 0;
  t.mock.method(mayoristas, "catalog", async () => { calls++; return { items: [] }; });
  t.mock.method(mayoristas, "createDraft", async () => { calls++; return { created: true, ficha: { id: "test" } }; });
  const app = express();
  app.use(express.json());
  app.use("/api/pub", require("../src/routes/publicador.routes"));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const token = (id, role = "ADMIN") => jwt.sign({ id, role }, process.env.JWT_SECRET);
  for (const method of ["GET", "POST"]) {
    const url = `http://127.0.0.1:${server.address().port}/api/pub/mayoristas/impotekno${method === "POST" ? "/fichas" : ""}`;
    for (const [auth, expected] of [[null, 401], [token(2), 403], [token(3, "CUSTOMER"), 403]]) {
      const r = await fetch(url, { method, headers: auth ? { Authorization: "Bearer " + auth } : {} });
      assert.equal(r.status, expected);
    }
    const before = calls;
    const ok = await fetch(url, { method, headers: { Authorization: "Bearer " + token(1) } });
    assert.equal(ok.status, method === "POST" ? 201 : 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.equal(calls, before + 1);
  }
  assert.equal(calls, 2);
});
