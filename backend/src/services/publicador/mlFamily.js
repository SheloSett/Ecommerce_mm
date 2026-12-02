const api = require("../ml/mlApi");
const { trustPhotoUrl } = require("../ml/mlPublishRules");
const { Problem } = require("./rules");

function checked(response, action) {
  if (!response.ok) throw new Problem(`${action}. ${response.message}`, response.status || 502);
  return response.data;
}

// Se usa tanto al publicar como para consultar una ficha guardada con el publicador anterior.
async function itemFamily(itemId, session, ctx) {
  if (!api.isId("item", itemId)) throw new Problem("Identificador de publicación inválido.");
  const opts = { fetchImpl: ctx.fetchImpl };
  const item = checked(await api.getItem(session.token, itemId, opts), "No se pudo leer la publicación");
  const up = item?.user_product_id;
  if (String(item?.seller_id) !== String(session.account.mlUserId) || !api.isId("userProduct", up)) {
    throw new Problem(`Mercado Libre todavía no confirmó el producto de la tienda para ${itemId}.`);
  }
  const product = checked(await api.call({ path: `/user-products/${up}`, token: session.token, ...opts }), "No se pudo consultar la familia");
  if (product?.id !== up || String(product.user_id) !== String(session.account.mlUserId) || !/^\d{1,20}$/.test(product.family_id)) {
    throw new Problem(`Mercado Libre todavía no confirmó la familia de ${itemId}.`);
  }
  return { id: String(product.family_id), up, attributes: product.attributes || [], permalink: `https://www.mercadolibre.com.ar/up/${up}` };
}

async function commonFamily(entries, session, ctx) {
  let first;
  const products = new Set();
  for (const { itemId, value, axis } of entries) {
    const family = await itemFamily(itemId, session, ctx);
    const attr = family.attributes.find((a) => a.id === axis);
    const matches = attr?.values?.some((v) => v.name?.trim().toLocaleLowerCase("es") === value.trim().toLocaleLowerCase("es"));
    if (!matches || (first && family.id !== first.id) || products.has(family.up)) {
      throw new Problem(`Mercado Libre no confirmó «${value}» como variante de la misma ficha (${itemId}).`, 409);
    }
    first ||= family;
    products.add(family.up);
  }
  return first;
}

async function familyPicture(source, session, ctx, cache) {
  if (cache.has(source)) return cache.get(source);
  if (!/^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\//.test(source) && source !== trustPhotoUrl()) {
    throw new Problem("La foto de la variante tiene una dirección desconocida.");
  }
  const image = await (ctx.fetchImpl || fetch)(source, { redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!image.ok) throw new Problem("No se pudo leer una de las fotos de la variante.");
  const form = new FormData();
  form.append("file", await image.blob(), "producto.jpg");
  const uploaded = checked(await api.call({ method: "POST", path: "/pictures/items/upload", token: session.token, multipart: form, fetchImpl: ctx.fetchImpl }), "Mercado Libre rechazó la foto");
  if (!uploaded?.id) throw new Problem("Mercado Libre no devolvió el identificador de la foto.");
  cache.set(source, uploaded.id);
  return uploaded.id;
}

async function addVariant({ family, axis, body, session, ctx, pictures, recordProduct }) {
  const opts = { token: session.token, fetchImpl: ctx.fetchImpl };
  const path = `/user-products-families/${family.id}`;
  const info = checked(await api.call({ path, ...opts }), "No se pudieron leer las características de la familia");
  if (!info?.child_attributes_ids?.includes(axis)) throw new Problem(`Mercado Libre no admite ${axis} como variante en esta familia.`);
  const attributes = info.child_attributes_ids.map((id) => {
    const attr = body.attributes.find((a) => a.id === id);
    const values = attr?.values || (attr?.value_name ? [{ name: attr.value_name }] : family.attributes.find((a) => a.id === id)?.values);
    if (!values?.length) throw new Problem(`Falta la característica ${id} para agregar la variante.`);
    return { id, values: values.map((v) => ({ id: v.id || null, name: v.name })) };
  });
  const ids = [];
  for (const { source } of body.pictures) ids.push({ id: await familyPicture(source, session, ctx, pictures) });
  const response = await api.call({ method: "POST", path: path + "/user-products", json: { attributes, pictures: ids }, ...opts });
  if (!response.ok && ["transient", "bad_response"].includes(response.kind)) {
    throw Object.assign(new Problem("Mercado Libre no confirmó si creó la variante. Revisá la familia antes de volver a publicar."), { uncertain: true });
  }
  const product = checked(response, "No se pudo agregar la variante a la familia");
  if (!api.isId("userProduct", product?.id)) throw Object.assign(new Problem("Mercado Libre no identificó la variante creada."), { uncertain: true });
  await recordProduct(product.id);
  if (String(product.family_id) !== family.id || String(product.user_id) !== String(session.account.mlUserId)) throw new Problem("Mercado Libre no confirmó la familia de la nueva variante.");
  const { price, category_id, currency_id, buying_mode, listing_type_id, shipping, sale_terms } = body;
  const offer = await api.call({ method: "POST", path: `/user-products/${product.id}/items`, json: { price, category_id, currency_id, buying_mode, listing_type_id, shipping, sale_terms }, ...opts });
  const inherited = new Set(product.attributes?.map((a) => a.id));
  return { ...offer, extraAttributes: body.attributes.filter((a) => a.id === "SELLER_SKU" || !inherited.has(a.id)) };
}

module.exports = { addVariant, commonFamily };
