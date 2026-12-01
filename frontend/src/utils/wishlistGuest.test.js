// Tests de los favoritos sin cuenta (utils/wishlistGuest.js). Correr con: npm test
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { guestWishlistIds, guestWishlistToStore, mergeFreshWishlist } from "./wishlistGuest.js";

describe("favoritos sin cuenta", () => {
  test("formato nuevo: lista de ids", () => {
    assert.deepEqual(guestWishlistIds([5, 9]), [5, 9]);
  });

  test("formato viejo: productos enteros guardados → sus ids", () => {
    assert.deepEqual(guestWishlistIds([{ id: 5, name: "Cable", price: 1000 }, { id: 9, name: "Funda" }]), [5, 9]);
  });

  test("mezcla, repetidos y basura: se descarta lo que no es un id", () => {
    assert.deepEqual(guestWishlistIds([5, { id: 5 }, "7", null, { name: "sin id" }, -1, 2.5, "x", { id: "12" }]), [5, 7, 12]);
  });

  test("lo guardado que no es una lista: vacío", () => {
    assert.deepEqual(guestWishlistIds(null), []);
    assert.deepEqual(guestWishlistIds({ id: 5 }), []);
  });

  test("se guardan solo los ids", () => {
    assert.deepEqual(guestWishlistToStore([{ id: 5, name: "Cable", price: 1000 }, { id: 9 }]), [5, 9]);
  });

  test("con lo fresco del servidor: reemplaza, saca los 404 y deja los que fallaron por otra cosa", () => {
    const shown = [{ id: 5 }, { id: 9, name: "Funda vieja" }, { id: 11 }];
    const fresh = new Map([[5, { id: 5, name: "Cable", price: 1200 }]]);
    const gone = new Set([11]);
    assert.deepEqual(mergeFreshWishlist([5, 9, 11], shown, fresh, gone), [
      { id: 5, name: "Cable", price: 1200 },
      { id: 9, name: "Funda vieja" },
    ]);
  });

  test("los ids guardados mandan: lo que se sacó mientras viajaba no vuelve, lo nuevo queda", () => {
    const shown = [{ id: 9, name: "Funda" }, { id: 20, name: "Recién agregado" }];
    const fresh = new Map([[5, { id: 5, name: "Cable" }], [9, { id: 9, name: "Funda hoy" }]]);
    // El 5 se sacó de favoritos mientras se pedían los productos: ya no está en los ids guardados
    assert.deepEqual(mergeFreshWishlist([9, 20, 33], shown, fresh, new Set()), [
      { id: 9, name: "Funda hoy" },
      { id: 20, name: "Recién agregado" },
      { id: 33 },
    ]);
  });
});
