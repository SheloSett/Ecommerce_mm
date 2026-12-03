const api = require("../ml/mlApi");
const { trustPhotoUrl } = require("../ml/mlPublishRules");
const { Problem } = require("./rules");

const AXIS_NAMES = { COLOR: "Color", MAIN_COLOR: "Color", SIZE: "Talle" };
const sameName = (a, b) => typeof a === "string" && typeof b === "string" && a.trim().toLocaleLowerCase("es") === b.trim().toLocaleLowerCase("es");
const axisName = (axis) => AXIS_NAMES[axis] || axis;
// «Color» por nombre vuelve a normalizarse a COLOR, incluso si no existe en la categoría.
// Un nombre distinto evita esa normalización y hace que ML lo registre como custom.
const customAxisName = (axis) => ["COLOR", "MAIN_COLOR"].includes(axis) ? "Color del accesorio" : `${axisName(axis)} de la variante`;
const attributeKey = (attr) => attr.id || `custom:${String(attr.name || "").trim().toLocaleLowerCase("es")}`;

// Un ID que no existe en la categoría debe enviarse por nombre. ML puede conservar el ID
// desconocido en el ítem sin usarlo para distinguir sus variantes (por ejemplo COLOR en tornillos).
function variantAxis(axis, definitions) {
  const spec = definitions.find((a) => a.id === axis);
  if (spec?.hierarchy && spec.hierarchy !== "CHILD_PK" && !spec.variation) {
    throw new Problem(`«${spec.name || axisName(axis)}» no permite separar variantes en esta categoría. Revisá la categoría antes de publicar.`);
  }
  return spec ? { id: axis } : { name: customAxisName(axis) };
}

function familyAttributes(info, family, body, axis) {
  if (!Array.isArray(info?.child_attributes_ids) || !Array.isArray(info?.custom_attributes_names)) {
    throw new Problem("Mercado Libre no devolvió las características de las variantes. No se agregó otra publicación.");
  }
  const custom = body.attributes.find((a) => !a.id && sameName(a.name, customAxisName(axis)));
  if (custom ? !info.custom_attributes_names.some((name) => sameName(name, custom.name)) : !info.child_attributes_ids.includes(axis)) {
    throw new Problem(`La familia todavía no tiene «${axisName(axis)}» configurado para distinguir variantes. Revisá la publicación existente antes de continuar.`);
  }
  const keys = [...info.child_attributes_ids.map((id) => ({ id })), ...info.custom_attributes_names.map((name) => ({ name }))];
  return keys.map((key) => {
    const match = (a) => attributeKey(a) === attributeKey(key);
    const attr = body.attributes.find(match) || family.attributes.find(match);
    const values = attr?.values || (attr?.value_name ? [{ name: attr.value_name }] : null);
    if (!values?.length) throw new Problem(`Falta la característica ${key.name || key.id} para agregar la variante.`);
    const inherited = family.attributes.find(match)?.values || [];
    // Las listas cerradas (p. ej. SALE_FORMAT) exigen el ID canónico. El formulario
    // guarda nombres; recuperar el ID del mismo valor ya validado en la familia.
    return { ...key, values: values.map((v) => ({ id: v.id || inherited.find((old) => sameName(old.name, v.name))?.id || null, name: v.name })) };
  });
}

async function checkVariant({ family, axis, body, session, ctx }) {
  const info = checked(await api.call({ path: `/user-products-families/${family.id}`, token: session.token, fetchImpl: ctx.fetchImpl }), "No se pudieron leer las características de la familia");
  return familyAttributes(info, family, body, axis);
}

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
    const attr = family.attributes.find((a) => !a.id && sameName(a.name, customAxisName(axis))) || family.attributes.find((a) => a.id === axis);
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
  const attributes = await checkVariant({ family, axis, body, session, ctx });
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
  if (!Array.isArray(product.attributes) || !product.attributes.length) throw new Problem("Mercado Libre no devolvió las características de la variante creada.");
  const inherited = new Set(product.attributes.map(attributeKey));
  // POST /user-products/:id/items hereda solo los atributos PK y rechaza los
  // atributos de impuestos/paquete y local_pick_up. POST /items acepta el cuerpo
  // completo y lo asocia al UP existente por sus valores canónicos. El publicador
  // comprueba esa asociación antes de continuar con otro color.
  const offer = { ...body, family_name: product.family_name || body.family_name, pictures: ids,
    attributes: [
      ...body.attributes.filter((a) => !inherited.has(attributeKey(a))),
      ...product.attributes.map((a) => ({ ...(a.id ? { id: a.id } : { name: a.name }),
        values: a.values.map((v) => ({ id: v.id || null, name: v.name })) })),
    ],
  };
  return api.createItem(session.token, offer, { fetchImpl: ctx.fetchImpl });
}

module.exports = { addVariant, commonFamily, variantAxis, checkVariant };
