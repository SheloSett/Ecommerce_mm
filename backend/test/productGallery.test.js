const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");

test("la galería acepta más de diez fotos al crear y al ampliar un producto", async (t) => {
  let saved;
  const save = async ({ data }) => (saved = { ...saved, ...data, id: 1 });
  const prismaPath = require.resolve("../src/lib/prisma");
  require.cache[prismaPath] = {
    id: prismaPath, filename: prismaPath, loaded: true,
    exports: {
      product: { findFirst: async () => null, findUnique: async () => saved, create: save },
      productVariant: { count: async () => 0 },
    },
  };
  const cloudinary = require("../src/config/cloudinary");
  const stock = require("../src/services/stock.service");
  const auth = require("../src/middleware/auth.middleware");
  t.mock.method(stock, "transaction", async (callback) => callback({ product: { update: save } }));
  t.mock.method(cloudinary, "uploadBuffer", async (buffer) => ({ secure_url: "foto-" + buffer.at(-1) }));
  const allow = (_req, _res, next) => next();
  t.mock.method(auth, "authMiddleware", allow);
  t.mock.method(auth, "adminMiddleware", allow);
  t.mock.method(auth, "requireAnyPermission", () => allow);

  const app = express();
  app.use("/products", require("../src/routes/product.routes"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/products";
  function photos(start, count) {
    const form = new FormData();
    for (let i = start; i < start + count; i++) {
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jokkAAAAASUVORK5CYII=", "base64");
      const photo = new Blob([png, Uint8Array.of(i)], { type: "image/png" });
      form.append("images", photo, i + ".png");
    }
    return form;
  }
  const expected = (count) => Array.from({ length: count }, (_, i) => "foto-" + i);
  const create = photos(0, 12);
  for (const [key, value] of Object.entries({ name: "Funda", price: "3", wholesalePrice: "2", cost: "1" })) {
    create.set(key, value);
  }
  const created = await fetch(url, { method: "POST", body: create });
  assert.equal(created.status, 201);
  assert.deepEqual((await created.json()).images, expected(12));

  const edit = photos(12, 11);
  saved.images.forEach((image) => edit.append("keepImages", image));
  const updated = await fetch(url + "/1", { method: "PUT", body: edit });
  assert.equal(updated.status, 200);
  assert.deepEqual((await updated.json()).images, expected(23));
  assert.deepEqual(saved.images, expected(23));
});
