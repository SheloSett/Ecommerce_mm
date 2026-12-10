// Guardar solo lo que se cambió (01/12/2026).
// Los formularios del panel mandaban SIEMPRE todos los campos con lo que mostraban al abrirse. Con la
// pantalla abierta desde antes, guardar un cambio cualquiera volvía a escribir valores viejos: revivía
// una oferta de campaña que el cron ya había terminado, pisaba un precio cambiado desde otra PC, o
// pasaba a MINORISTA a un mayorista recién aprobado al editarle el teléfono. Acá están las cuentas
// (sin React, para poder probarlas con node --test): qué cambió respecto de lo que se mostró, y el
// pedido al servidor con solo eso.

import { isCounted, depotStartStock } from "./depotStock.js";

// Valor de un campo de formulario para comparar: null/undefined/"" son lo mismo, sin espacios de más.
// numeric: "1500" y "1500.00" son el mismo precio.
export function normalizeFieldValue(v, numeric = false) {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "true" : "false";
  const s = String(v).trim();
  if (s === "") return "";
  if (numeric) {
    const n = Number(s);
    if (Number.isFinite(n)) return String(n);
  }
  return s;
}

export function sameFieldValue(a, b, numeric = false) {
  return normalizeFieldValue(a, numeric) === normalizeFieldValue(b, numeric);
}

// Claves de `keys` cuyo valor en `current` es distinto del de `base` (lo que se mostró al abrir).
export function changedFields(base, current, keys, { numeric = [] } = {}) {
  const b = base || {};
  const c = current || {};
  return keys.filter((k) => !sameFieldValue(b[k], c[k], numeric.includes(k)));
}

// { clave: valor actual } de las que cambiaron
export function pickChanged(base, current, keys, opts) {
  const out = {};
  for (const k of changedFields(base, current, keys, opts)) out[k] = current[k];
  return out;
}

// ── Productos ─────────────────────────────────────────────────────────────────

// Mismo cálculo que getProductsAdmin (backend): -1 = alguna variante ilimitada, si no la suma; null = sin variantes
export function variantStockTotalOf(variants) {
  const list = (Array.isArray(variants) ? variants : []).filter((v) => v && v.active !== false);
  if (list.length === 0) return null;
  if (list.some((v) => v.stockUnlimited)) return -1;
  return list.reduce((s, v) => s + (Number(v.stock) || 0), 0);
}

// Fila del listado actualizada con el producto recién leído (GET /products/:id, que trae las variantes
// activas). _count.variants y variantStockTotal se recalculan con lo leído; lo que solo trae el listado
// (vendidas, capital) se conserva.
export function mergeFreshProduct(row, fresh) {
  if (!fresh) return row;
  // eslint-disable-next-line no-unused-vars
  const { variants, attributes, soldOut, ...scalars } = fresh;
  const active = Array.isArray(variants) ? variants.filter((v) => v && v.active !== false) : null;
  return {
    ...row,
    ...scalars,
    ...(active ? {
      _count: { ...(row?._count || {}), variants: active.length },
      variantStockTotal: variantStockTotalOf(active),
    } : {}),
  };
}

const PRICE_KEYS = ["price", "salePrice", "wholesalePrice", "wholesaleSalePrice"];

// Precios y costo de un producto (o variante) como los muestra un formulario (strings)
export function priceFieldsOf(p) {
  const s = (v) => (v === null || v === undefined ? "" : String(v));
  return {
    price: s(p?.price),
    salePrice: s(p?.salePrice),
    wholesalePrice: s(p?.wholesalePrice),
    wholesaleSalePrice: s(p?.wholesaleSalePrice),
    cost: s(p?.cost),
  };
}

// Edición rápida de un producto: valores del formulario + `base` (lo que se mostró) + stockBase
export function productQuickValues(p) {
  const values = {
    ...priceFieldsOf(p),
    minQuantity: p?.minQuantity?.toString() || "1",
    stock: p?.stock?.toString() || "0",
    stockUnlimited: p?.stockUnlimited || false,
    // "Se consigue del proveedor" (10/12/2026, utils/depotStock.js): ∞ que cuenta lo del depósito en stock
    counted: isCounted(p),
    sku: p?.sku || "",
  };
  // stockBase: el número que se mostró al abrir. Se manda junto con el stock (solo si se cambió)
  // para que el backend aplique la diferencia y no pise una venta del medio.
  return { ...values, stockBase: values.stock, base: { ...values } };
}

export function variantQuickValues(v) {
  const values = {
    ...priceFieldsOf(v),
    stock: v?.stock?.toString() || "0",
    stockUnlimited: v?.stockUnlimited || false,
    counted: isCounted(v), // ver productQuickValues
    sku: v?.sku || "",
  };
  return {
    ...values,
    stockBase: values.stock,
    // Visibility leído del backend para saber qué inputs de precio mostrar (heredada del atributo)
    visibility: v?.visibility || "AMBOS",
    base: { ...values },
  };
}

// Marcar o desmarcar "se consigue del proveedor" (contar el depósito) en la edición rápida.
export function withCounted(vals, on) {
  if (!on) return { ...vals, counted: false };
  return { ...vals, counted: true, stock: depotStartStock(vals?.base, vals?.stock) };
}

// ∞ que cuenta el depósito, según lo que muestra el formulario
const countsDepot = (vals) => Boolean(vals?.stockUnlimited && vals?.counted);

// Un ∞ común manda 0, como siempre. Uno que cuenta el depósito manda lo que hay (antes mandaba 0 y
// guardar cualquier cosa lo borraba). El depósito puede estar en negativo (vendidos sin tener): si no
// se tocó, es igual a la base y no se manda.
function stockPart(vals) {
  const stockToSend = vals.stockUnlimited && !vals.counted ? 0 : (parseInt(vals.stock, 10) || 0);
  const stockBase = parseInt(vals.stockBase, 10) || 0;
  return stockToSend !== stockBase ? { stock: stockToSend, stockBase } : {};
}

// Pedido para PATCH /products/:id/quick con solo lo cambiado. {} = no hay nada que guardar.
function depotPart(vals) {
  const now = countsDepot(vals);
  if (now === countsDepot(vals?.base)) return {};
  // true = el colchón de siempre (10); null = deja de contar el depósito
  return { depotBuffer: now ? true : null };
}

export function quickProductPayload(vals) {
  const base = vals?.base || {};
  const payload = {};
  for (const k of changedFields(base, vals, [...PRICE_KEYS, "minQuantity", "cost", "sku"], { numeric: [...PRICE_KEYS, "minQuantity", "cost"] })) {
    if (k === "price") payload.price = vals.price;
    else if (k === "minQuantity") payload.minQuantity = vals.minQuantity;
    // Como antes: costo y SKU vacíos no se mandan (el costo es obligatorio; el SKU no se borraba de acá)
    else if (k === "cost" || k === "sku") { if (vals[k] !== "") payload[k] = vals[k]; }
    else payload[k] = vals[k] || null; // ofertas y mayorista: vacío = sin
  }
  if (Boolean(vals.stockUnlimited) !== Boolean(base.stockUnlimited)) payload.stockUnlimited = Boolean(vals.stockUnlimited);
  return { ...payload, ...depotPart(vals), ...stockPart(vals) };
}

// Pedido para PUT /variants/:id con solo lo cambiado. {} = no hay nada que guardar.
export function quickVariantPayload(vals) {
  const base = vals?.base || {};
  const payload = {};
  for (const k of changedFields(base, vals, [...PRICE_KEYS, "cost", "sku"], { numeric: [...PRICE_KEYS, "cost"] })) {
    // Precios y costo vacíos → null (la variante usa el del producto); el SKU vacío lo borra el backend
    payload[k] = k === "sku" ? vals.sku : (vals[k] === "" ? null : vals[k]);
  }
  if (Boolean(vals.stockUnlimited) !== Boolean(base.stockUnlimited)) payload.stockUnlimited = Boolean(vals.stockUnlimited);
  return { ...payload, ...depotPart(vals), ...stockPart(vals) };
}

// Después de guardar: lo que devolvió el servidor pasa a ser lo mostrado y la nueva base. Así no se
// vuelve a aplicar la misma diferencia de stock y un valor que cambió por otro lado (ej. terminó la
// campaña de oferta) se ve como quedó en vez de seguir mostrando el viejo.
// sent (01/12/2026): los valores con los que se mandó el guardado. Un campo que se escribió MIENTRAS se
// guardaba (ya no es igual a lo mandado) se conserva: antes se pisaba con la respuesta y se perdía sin
// aviso. La base sí pasa a ser lo guardado, así ese campo queda como "cambiado" y va en el próximo guardado.
// El stock escrito en el medio es relativo al que se veía al guardar (lo mandado), no al que devolvió el
// servidor: ese pasa a ser su stockBase.
export function afterQuickSave(vals, saved, kind = "product", sent = null) {
  if (!saved) return vals;
  const fresh = kind === "variant" ? variantQuickValues(saved) : productQuickValues(saved);
  // visibility (variante) no viene de lo editable: se conserva
  // Antes: return { ...vals, ...fresh, ...(visibility) }
  const out = { ...vals, ...fresh, ...(kind === "variant" ? { visibility: vals.visibility ?? fresh.visibility } : {}) };
  if (sent && vals) {
    for (const k of Object.keys(fresh.base)) {
      if (!sameFieldValue(vals[k], sent[k])) out[k] = vals[k];
    }
    if (!sameFieldValue(vals.stock, sent.stock)) out.stockBase = sent.stock;
  }
  return out;
}

// ── Clientes ──────────────────────────────────────────────────────────────────

export const CUSTOMER_EDIT_KEYS = ["email", "name", "phone", "type", "status", "notes"];

export function customerEditValues(c) {
  return {
    email: c?.email || "",
    name: c?.name || "",
    phone: c?.phone || "",
    type: c?.type || "",
    status: c?.status || "",
    notes: c?.notes || "",
  };
}

// Pedido para PUT /customers/:id: solo los campos cambiados respecto de lo que mostraba el modal (base),
// más la contraseña si se escribió una.
export function customerEditPayload(base, form) {
  const payload = pickChanged(base, form, CUSTOMER_EDIT_KEYS);
  if (form?.password && form.password.trim()) payload.password = form.password.trim();
  return payload;
}
