const prisma = require("../lib/prisma"); // cliente único (ver lib/prisma.js)
const { reportError } = require("../services/errorAlerts.service");
// Helper reutilizado para limpiar imágenes al auto-borrar productos creados por una compra.
// syncProductVisibility: después de una compra se republica lo que volvió a tener stock (ver syncPurchaseProducts).
const { deleteProductImages, syncProductVisibility } = require("./product.controller");
// Todo cambio de stock pasa por services/stock.service.js (ver ahí el porqué).
const stockService = require("../services/stock.service");
const { adjustStock, recordInitial, lockUnits, actorOf, REASONS } = stockService;

// Stock de una compra: siempre con la transacción de la compra (tx) y sin respetar los ilimitados (las
// compras siempre sumaron igual). La publicación no se toca acá: se resuelve después de la transacción
// con syncPurchaseProducts (lo que vuelve a tener stock se republica, salvo lo ocultado a mano).
function purchaseStock(tx, target, delta, ctx, note = null) {
  return adjustStock({
    ...(target.variantId ? { variantId: target.variantId } : { productId: target.productId }),
    delta,
    reason: REASONS.COMPRA,
    ref:    ctx?.purchaseId ? { type: "purchase", id: ctx.purchaseId } : null,
    actor:  ctx?.actor ?? null,
    note,
    tx,
    respectUnlimited: false,
    visibility:       "none",
  });
}

// ──────────────────────────────────────────────────────────────────────────────
// Helpers compartidos para APLICAR / REVERTIR el efecto de un item de compra.
// Operan sobre un cliente de transacción (tx) para garantizar atomicidad y se
// reutilizan en createPurchase, updatePurchase y deletePurchase.
// ──────────────────────────────────────────────────────────────────────────────

// Redondeo del costo promedio ponderado — mismo criterio que la versión original (ceil a 2 decimales).
function roundCost(raw) {
  return Math.ceil(raw * 100) / 100;
}

// Aplica un item: busca por SKU (producto y luego variante), suma stock y recalcula el costo
// promedio ponderado; si el SKU no existe crea un producto nuevo inactivo. Devuelve el objeto a
// persistir como PurchaseItem, incluyendo el SNAPSHOT (prevCost/prevStock/variantId/
// prevVariantStock/createdProduct) que permite revertir la compra después.
//
// NOTA: esta es la misma lógica que antes estaba inline dentro de createPurchase; se extrajo a este
// helper para poder reutilizarla en la edición de compras y no duplicar el cálculo del promedio.
// `item` debe traer { sku, productName, cost (number), quantity (number), productId? }.
// `productId` es una PISTA opcional: en la EDICIÓN, una fila ya ligada a un producto la trae para
// reusar ese producto (y no crear un duplicado cuando no tiene SKU).
// `ctx` = { purchaseId, actor }: para el historial de stock.
// El stock pasa por el servicio de stock con la fila bloqueada: el costo promedio se calcula con el
// stock (before) y el costo que había de verdad en ese momento, leídos con la fila bloqueada, no con los
// leídos antes, que una venta u otra compra del medio podía haber cambiado.
async function applyItemTx(tx, item, ctx = {}) {
  const { sku, productName, cost: itemCost, quantity: itemQty } = item;
  const hintId = item.productId ? parseInt(item.productId) : null;

  let productId = null;
  let prevCost = null;
  let prevStock = null;
  let variantId = null;
  let prevVariantStock = null;
  let createdProduct = false;

  // Si se ingresó un SKU, buscar primero en productos y luego en variantes
  if (sku && sku.trim()) {
    const skuTrim = sku.trim();

    // 1. Buscar por SKU de producto
    const existingProduct = await findBySkuTx(tx.product, skuTrim);

    if (existingProduct) {
      // Sumar el stock del producto. before = stock de ANTES (snapshot para poder revertir).
      const moved = await purchaseStock(tx, { productId: existingProduct.id }, itemQty, ctx);
      // El costo se relee con la fila ya bloqueada: el leído arriba puede ser viejo si otra compra del
      // mismo producto terminó mientras esta esperaba el candado (y su promedio se perdería).
      const locked = await tx.product.findUnique({ where: { id: existingProduct.id } });
      prevStock = moved.ok ? moved.before : existingProduct.stock;
      prevCost  = locked?.cost ?? null;

      // Recalcular costo promedio ponderado
      const oldStock = prevStock;
      const newStock = moved.ok ? moved.after : oldStock + itemQty;
      const oldCost  = locked?.cost || 0;
      const rawCost  = newStock > 0 ? (oldCost * oldStock + itemCost * itemQty) / newStock : itemCost;
      const newCost  = roundCost(rawCost);

      // Antes: data: { stock: newStock, cost: newCost } (el stock ya lo sumó el servicio)
      await tx.product.update({
        where: { id: existingProduct.id },
        data: { cost: newCost },
      });

      productId = existingProduct.id;
    } else {
      // 2. Buscar por SKU de variante
      const existingVariant = await findBySkuTx(tx.productVariant, skuTrim, {
        include: { product: { select: { id: true, cost: true } } },
      });

      if (existingVariant) {
        // Sumar stock a la variante específica. before = stock de ANTES (snapshot para revertir).
        variantId        = existingVariant.id;
        const moved      = await purchaseStock(tx, { variantId: existingVariant.id }, itemQty, ctx);
        // El costo es del producto padre: se toma su candado y se lee con la fila bloqueada (otra compra
        // de otra variante del mismo producto puede haberlo cambiado mientras esta esperaba).
        const parent     = await tx.product.update({ where: { id: existingVariant.product.id }, data: { updatedAt: new Date() } });
        prevVariantStock = moved.ok ? moved.before : existingVariant.stock;
        prevCost         = parent.cost ?? null;

        const oldVariantStock = prevVariantStock;
        const newVariantStock = moved.ok ? moved.after : oldVariantStock + itemQty;

        // Actualizar costo promedio ponderado del producto padre
        const oldCost = parent.cost || 0;
        const rawCost = newVariantStock > 0
          ? (oldCost * oldVariantStock + itemCost * itemQty) / newVariantStock
          : itemCost;
        const newCost = roundCost(rawCost);

        await tx.product.update({
          where: { id: existingVariant.product.id },
          data: { cost: newCost },
        });

        productId = existingVariant.product.id;
      }
    }
  }

  // Si no hubo match por SKU pero la fila trae una pista de productId (edición de una línea ya ligada
  // a un producto, p.ej. un producto creado sin SKU) → reusar ese producto en vez de crear otro.
  if (productId === null && hintId) {
    const hinted = await tx.product.findUnique({ where: { id: hintId } });
    if (hinted) {
      const moved = await purchaseStock(tx, { productId: hintId }, itemQty, ctx);
      // Costo releído con la fila bloqueada (ver el caso del SKU de producto)
      const locked = await tx.product.findUnique({ where: { id: hintId } });
      prevStock = moved.ok ? moved.before : hinted.stock;
      prevCost  = locked?.cost ?? null;

      const oldStock = prevStock;
      const newStock = moved.ok ? moved.after : oldStock + itemQty;
      const oldCost  = locked?.cost || 0;
      const rawCost  = newStock > 0 ? (oldCost * oldStock + itemCost * itemQty) / newStock : itemCost;

      // Antes: data: { stock: newStock, cost: ... } (el stock ya lo sumó el servicio)
      await tx.product.update({
        where: { id: hintId },
        data: { cost: roundCost(rawCost) },
      });
      productId = hintId;
    }
  }

  // Si no se encontró producto existente por SKU → crear producto nuevo inactivo
  // El admin deberá completar los datos (precio, categoría, etc.) y publicarlo
  if (productId === null) {
    const newProduct = await tx.product.create({
      data: {
        name:   productName.trim(),
        price:  0,              // El admin lo completará antes de publicar
        cost:   itemCost,
        stock:  itemQty,
        active: false,          // Inactivo hasta que el admin lo configure
        // ...y que la republicación automática por stock no lo publique antes, con precio 0 (B12)
        hiddenByAdmin: true,
        sku:    sku?.trim() || null,
      },
    });
    productId      = newProduct.id;
    createdProduct = true; // marcado para la confirmación de auto-borrado al revertir
    prevStock      = 0;
    prevCost       = null;
    // El producto nace con el stock de la compra: queda anotado en el historial
    await recordInitial({
      productId: newProduct.id, stock: itemQty, reason: REASONS.COMPRA, tx,
      ref: ctx.purchaseId ? { type: "purchase", id: ctx.purchaseId } : null, actor: ctx.actor ?? null,
      note: "Producto nuevo creado por la compra",
    });
  }

  return {
    sku:         sku?.trim() || null,
    productName: productName.trim(),
    cost:        itemCost,
    quantity:    itemQty,
    productId,
    prevCost,
    prevStock,
    variantId,
    prevVariantStock,
    createdProduct,
  };
}

// ¿Hubo compras de este producto DESPUÉS de esta línea? (ids más altos, de otras compras: el id sigue el
// orden en que se aplicaron). Si las hubo, esas ya promediaron el costo encima de esta, así que volver al
// costo de antes de esta compra (prevCost) borraría ese promedio.
async function hasLaterPurchasesTx(tx, item) {
  const later = await tx.purchaseItem.count({
    where: { productId: item.productId, id: { gt: item.id }, purchaseId: { not: item.purchaseId } },
  });
  return later > 0;
}

// Suma (o resta) unidades al producto o a la variante de una línea, sin bajar de 0.
async function moveStockTx(tx, { productId, variantId }, delta, ctx = {}) {
  if (delta === 0) return;
  await purchaseStock(tx, { productId, variantId }, delta, ctx, "Compra editada");
}

// Revierte el efecto de un PurchaseItem ya guardado: resta el stock que agregó y restaura el costo
// previo (producto o variante). NO borra productos creados — esa decisión la toma el admin y la
// ejecuta deleteCreatedProductsTx. Si el producto ya no existe, no hace nada.
// El costo se restaura solo si no hubo compras posteriores del producto (B11 de la auditoría): antes se
// restauraba siempre y se perdía el promedio de esas compras (la ganancia del dashboard se inflaba).
async function revertItemTx(tx, item, ctx = {}, note = "Compra borrada") {
  if (!item.productId) return;

  const product = await tx.product.findUnique({ where: { id: item.productId } });
  if (!product) return; // el producto ya no existe (borrado a mano): nada que revertir

  const restoreCost = item.prevCost !== null && item.prevCost !== undefined && !(await hasLaterPurchasesTx(tx, item));
  // Restar el stock que agregó la línea (de la variante si la tenía), sin bajar de 0. Si la variante ya
  // no existe, no hay stock que restar (igual que antes).
  await purchaseStock(tx, { productId: item.productId, variantId: item.variantId }, -item.quantity, ctx, note);
  // Restaurar el costo previo del producto ("el costo debería quedar como el de antes"), si tenemos
  // snapshot y no hubo compras posteriores. Antes iba en el mismo update que el stock.
  if (restoreCost) {
    await tx.product.update({ where: { id: item.productId }, data: { cost: item.prevCost } });
  }
}

// Publica u oculta los productos tocados por una compra según el stock que les quedó (sin republicar
// lo que el admin ocultó a mano). Antes las compras no lo hacían: un producto que se había ocultado
// solo al quedarse sin stock seguía sin verse en la tienda después de reponerlo. Se llama después de
// la transacción, como el resto de los movimientos de stock (pedidos, edición rápida, variantes).
async function syncPurchaseProducts(items) {
  const ids = [...new Set((items || []).map((it) => it.productId).filter(Boolean))];
  for (const productId of ids) {
    try {
      await syncProductVisibility(productId);
    } catch (err) {
      // Antes solo console.error: un producto repuesto podía seguir oculto sin que nadie se enterara
      reportError("Stock", `Compra: no se pudo publicar el producto ${productId} después de reponerlo`, "Revisá si se ve en la tienda. " + err.message);
    }
  }
}

// Producto o variante por SKU, sin distinguir mayúsculas, como la pantalla de Compras
// (AdminPurchases.jsx, handleSkuBlur). Antes la búsqueda era exacta: la pantalla mostraba
// "actualiza stock" para "abc-01" contra "ABC-01", pero al guardar no lo encontraba y creaba un
// producto nuevo oculto con precio 0 que se quedaba con el stock. Primero el exacto, por si hubiera
// dos SKU que solo difieren en mayúsculas.
async function findBySkuTx(model, sku, extra = {}) {
  return (await model.findFirst({ where: { sku }, ...extra }))
    || model.findFirst({ where: { sku: { equals: sku, mode: "insensitive" } }, ...extra });
}

// A qué producto/variante va una línea, SIN tocar nada (la misma búsqueda que applyItemTx: SKU de
// producto, SKU de variante, pista productId). null = no existe y applyItemTx va a crear uno nuevo.
async function resolveTargetTx(tx, item) {
  const skuTrim = item.sku?.trim();
  if (skuTrim) {
    const product = await findBySkuTx(tx.product, skuTrim);
    if (product) return { productId: product.id, variantId: null };
    const variant = await findBySkuTx(tx.productVariant, skuTrim);
    if (variant) return { productId: variant.productId, variantId: variant.id };
  }
  const hintId = item.productId ? parseInt(item.productId) : null;
  if (hintId) {
    const hinted = await tx.product.findUnique({ where: { id: hintId } });
    if (hinted) return { productId: hinted.id, variantId: null };
  }
  return null;
}
const targetKey = (productId, variantId) => `${productId}:${variantId ?? ""}`;

// Borra (dentro de tx) los productos CREADOS por la compra cuya decisión del admin sea "delete".
// Un producto con ventas (OrderItem) NO se puede borrar (FK restrictiva) → se mantiene y se reporta.
// Devuelve { deleted: [{ id, images }], skippedDueToSales: [name...] }.
async function deleteCreatedProductsTx(tx, createdItems, productDecisions) {
  const deleted = [];
  const skippedDueToSales = [];

  for (const item of createdItems) {
    // El admin debe haber elegido "delete" explícitamente; por defecto se mantiene.
    const decision = productDecisions[item.productId] ?? productDecisions[String(item.productId)];
    if (decision !== "delete") continue;

    const product = await tx.product.findUnique({ where: { id: item.productId } });
    if (!product) continue; // ya no existe

    // OrderItem.product es relación requerida sin onDelete → un producto vendido no se puede borrar.
    const sales = await tx.orderItem.count({ where: { productId: item.productId } });
    if (sales > 0) {
      skippedDueToSales.push(product.name);
      continue;
    }

    // cartItems / wishlist / variantes / atributos se borran en cascada (onDelete: Cascade en el schema)
    await tx.product.delete({ where: { id: item.productId } });
    deleted.push({ id: item.productId, images: product.images });
  }

  return { deleted, skippedDueToSales };
}

// Valida y normaliza los items entrantes. Lanza { status, error } si algo es inválido.
function parseItems(items) {
  const parsed = [];
  for (const item of items) {
    const { sku, productName, cost, quantity } = item;
    const itemCost = parseFloat(cost);
    const itemQty  = parseInt(quantity);

    if (!productName || !productName.trim()) {
      throw { status: 400, error: "Todos los productos deben tener nombre" };
    }
    if (isNaN(itemCost) || itemCost < 0) {
      throw { status: 400, error: `Costo inválido en "${productName}"` };
    }
    if (isNaN(itemQty) || itemQty <= 0) {
      throw { status: 400, error: `Cantidad inválida en "${productName}"` };
    }
    // productId: pista opcional usada solo en la edición (ver applyItemTx).
    parsed.push({ sku, productName, cost: itemCost, quantity: itemQty, productId: item.productId ?? null });
  }
  return parsed;
}

// Resuelve el nombre del proveedor a guardar como snapshot. Si viene supplierId usa el nombre real
// de la entidad; si no, cae al texto libre `supplier` (compatibilidad hacia atrás).
async function resolveSupplierName(tx, supplierId, supplierText) {
  if (supplierId) {
    const sup = await tx.supplier.findUnique({ where: { id: parseInt(supplierId) } });
    if (sup) return sup.name;
  }
  return supplierText ? supplierText.trim() : "";
}

// Opciones de transacción: damos margen porque cada item hace varias queries.
const TX_OPTS = { timeout: 20000, maxWait: 10000 };

// ──────────────────────────────────────────────────────────────────────────────
// Endpoints
// ──────────────────────────────────────────────────────────────────────────────

// GET /api/purchases — listar todas las compras con sus items
const getPurchases = async (req, res) => {
  try {
    const purchases = await prisma.purchase.findMany({
      include: { items: true },
      orderBy: { date: "desc" },
    });
    res.json(purchases);
  } catch (err) {
    console.error("Error al listar compras:", err);
    res.status(500).json({ error: "Error al listar compras" });
  }
};

// GET /api/purchases/:id — detalle de una compra
const getPurchaseById = async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const purchase = await prisma.purchase.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!purchase) return res.status(404).json({ error: "Compra no encontrada" });
    res.json(purchase);
  } catch (err) {
    console.error("Error al obtener compra:", err);
    res.status(500).json({ error: "Error al obtener compra" });
  }
};

// POST /api/purchases — registrar una nueva compra
// Body: { supplier?, supplierId?, date, items: [{ sku?, productName, cost, quantity }] }
const createPurchase = async (req, res) => {
  const { supplier, supplierId, date, items } = req.body;

  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "Debe incluir al menos un producto" });
  }

  let parsedItems;
  try {
    parsedItems = parseItems(items);
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.error || "Datos inválidos" });
  }

  try {
    const purchase = await stockService.transaction(async (tx) => {
      const supplierName = await resolveSupplierName(tx, supplierId, supplier);
      if (!supplierName) {
        throw { status: 400, error: "El proveedor es requerido" };
      }

      // Las líneas se aplican en el orden en que se cargaron, así que antes se toman los candados de todos
      // los productos y variantes que tocan, en el orden fijo de siempre: dos compras (o una compra y una
      // venta) con los mismos productos no se traban entre sí.
      const targets = [];
      for (const it of parsedItems) {
        const t = await resolveTargetTx(tx, it);
        if (t) targets.push(t);
      }
      await lockUnits(tx, targets);

      // La compra se crea primero (sin líneas) para que cada movimiento del historial de stock lleve su
      // número. Antes se creaba al final, junto con las líneas; dentro de la transacción es lo mismo.
      const created = await tx.purchase.create({
        data: {
          supplier:   supplierName,
          supplierId: supplierId ? parseInt(supplierId) : null,
          date:       date ? new Date(date) : new Date(),
        },
      });
      const ctx = { purchaseId: created.id, actor: actorOf(req.user) };

      // La lógica por-item (buscar SKU producto/variante, sumar stock, recalcular costo promedio
      // ponderado o crear producto inactivo) ahora vive en applyItemTx() — ver nota en el helper.
      const purchaseItems = [];
      for (const it of parsedItems) {
        purchaseItems.push(await applyItemTx(tx, it, ctx));
      }

      return tx.purchase.update({
        where:   { id: created.id },
        data:    { items: { create: purchaseItems } },
        include: { items: true },
      });
    }, TX_OPTS);

    await syncPurchaseProducts(purchase.items);
    res.status(201).json(purchase);
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.error });
    console.error("Error al crear compra:", err);
    res.status(500).json({ error: "Error al crear compra" });
  }
};

// PUT /api/purchases/:id — editar una compra (cada línea aplica solo la diferencia con la versión
// anterior; ver el paso 1). Body: { supplier?, supplierId?, date, items: [...],
// productDecisions: { [productId]: "delete" | "keep" } } — decisiones para productos creados por la
// compra original que el admin quiera auto-borrar.
const updatePurchase = async (req, res) => {
  const id = parseInt(req.params.id);
  const { supplier, supplierId, date, items, productDecisions = {} } = req.body;

  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "Debe incluir al menos un producto" });
  }

  let parsedItems;
  try {
    parsedItems = parseItems(items);
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.error || "Datos inválidos" });
  }

  try {
    const original = await prisma.purchase.findUnique({ where: { id }, include: { items: true } });
    if (!original) return res.status(404).json({ error: "Compra no encontrada" });

    const ctx = { purchaseId: id, actor: actorOf(req.user) };
    const result = await stockService.transaction(async (tx) => {
      const supplierName = await resolveSupplierName(tx, supplierId, supplier);
      if (!supplierName) {
        throw { status: 400, error: "El proveedor es requerido" };
      }

      // Antes: revertía TODAS las líneas (restando con tope en 0 y volviendo al costo de antes de la
      // compra) y las volvía a aplicar enteras. Si parte de lo comprado ya se había vendido, el stock
      // volvía al total comprado (stock fantasma), y el costo perdía el promedio de las compras
      // posteriores aunque solo se corrigiera el proveedor. Ahora cada línea que sigue se compara con la
      // vieja y se aplica solo la diferencia (B11 de la auditoría).

      // 1. Emparejar cada línea nueva con la vieja del mismo producto/variante
      const unpaired = new Map(); // targetKey → líneas viejas todavía sin pareja
      const removed = [];         // líneas viejas que ya no están
      for (const item of original.items) {
        if (!item.productId) { removed.push(item); continue; }
        const key = targetKey(item.productId, item.variantId);
        if (!unpaired.has(key)) unpaired.set(key, []);
        unpaired.get(key).push(item);
      }
      const pairs = []; // [vieja, nueva, destino]
      const added = []; // nuevas sin vieja → se aplican como en una compra nueva
      const targets = []; // todo lo que esta edición puede tocar, para tomar los candados en orden
      for (const it of parsedItems) {
        const target = await resolveTargetTx(tx, it);
        if (target) targets.push(target);
        const old = target ? unpaired.get(targetKey(target.productId, target.variantId))?.shift() : null;
        if (old) pairs.push([old, it, target]); else added.push(it);
      }
      for (const rest of unpaired.values()) removed.push(...rest);
      // Candados de todo lo que se va a tocar, en el orden fijo (ver createPurchase)
      await lockUnits(tx, [
        ...targets,
        ...original.items.filter((it) => it.productId).map((it) => ({ productId: it.productId, variantId: it.variantId })),
      ]);

      // 2. Líneas que siguen: solo la diferencia
      for (const [old, it, target] of pairs) {
        const sameQty  = old.quantity === it.quantity;
        const sameCost = old.cost === it.cost;
        if (!sameQty || !sameCost) {
          const later = await hasLaterPurchasesTx(tx, old);
          if (!sameCost && later) {
            throw { status: 400, error: `No se puede cambiar el costo de "${it.productName.trim()}" en esta compra: después hubo otra compra de ese producto que ya promedió el costo. Corregilo desde el producto.` };
          }
          await moveStockTx(tx, target, it.quantity - old.quantity, ctx);
          if (!later) {
            // Costo promedio como si la compra se hubiera cargado bien desde el principio: con el stock y
            // el costo de ANTES de la compra (snapshot), no con el stock de hoy.
            const base     = (old.variantId ? old.prevVariantStock : old.prevStock) || 0;
            const prevCost = old.prevCost || 0;
            const total    = base + it.quantity;
            const cost     = total > 0 ? roundCost((prevCost * base + it.cost * it.quantity) / total) : it.cost;
            await tx.product.update({ where: { id: target.productId }, data: { cost } });
          }
          // Con compras posteriores y el mismo costo: cambia el stock y el costo promedio queda como está.
        }
        // El snapshot (prevCost/prevStock) no cambia: sigue siendo el de antes de esta compra.
        await tx.purchaseItem.update({
          where: { id: old.id },
          data:  { sku: it.sku?.trim() || null, productName: it.productName.trim(), cost: it.cost, quantity: it.quantity },
        });
      }

      // 3. Líneas que se sacaron: se revierten, y los productos que había creado la compra → decisión del
      //    admin (borrar/mantener)
      for (const item of removed) {
        await revertItemTx(tx, item, ctx, "Línea sacada de la compra");
      }
      const createdItems = removed.filter((it) => it.createdProduct && it.productId);
      const { deleted, skippedDueToSales } = await deleteCreatedProductsTx(tx, createdItems, productDecisions);
      if (removed.length) {
        await tx.purchaseItem.deleteMany({ where: { id: { in: removed.map((it) => it.id) } } });
      }

      // 4. Líneas nuevas: como en una compra nueva (snapshot sobre el estado de hoy)
      const newItems = [];
      for (const it of added) {
        newItems.push(await applyItemTx(tx, it, ctx));
      }

      // 5. Actualizar la compra con los nuevos datos + items nuevos
      const updated = await tx.purchase.update({
        where: { id },
        data: {
          supplier:   supplierName,
          supplierId: supplierId ? parseInt(supplierId) : null,
          date:       date ? new Date(date) : original.date,
          ...(newItems.length ? { items: { create: newItems } } : {}),
        },
        include: { items: true },
      });

      return { updated, deleted, skippedDueToSales };
    }, TX_OPTS);

    // Limpiar imágenes de los productos borrados (efecto de filesystem, fuera de la transacción)
    for (const p of result.deleted) {
      await deleteProductImages(p.images);
    }

    // Los de antes (por si una línea cambió de producto o bajó la cantidad) y los de ahora
    await syncPurchaseProducts([...original.items, ...(result.updated?.items || [])]);
    res.json({
      ...result.updated,
      _deletedProducts: result.deleted.map((p) => p.id),
      _skippedDueToSales: result.skippedDueToSales,
    });
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.error });
    console.error("Error al editar compra:", err);
    res.status(500).json({ error: "Error al editar compra" });
  }
};

// DELETE /api/purchases/:id — eliminar una compra revirtiendo su efecto.
// Body: { productDecisions: { [productId]: "delete" | "keep" } } para los productos creados por la compra.
const deletePurchase = async (req, res) => {
  const id = parseInt(req.params.id);
  const { productDecisions = {} } = req.body || {};

  try {
    const purchase = await prisma.purchase.findUnique({ where: { id }, include: { items: true } });
    if (!purchase) return res.status(404).json({ error: "Compra no encontrada" });

    const ctx = { purchaseId: id, actor: actorOf(req.user) };
    const result = await stockService.transaction(async (tx) => {
      // Candados de todo lo que se va a tocar, en el orden fijo (ver createPurchase)
      await lockUnits(tx, purchase.items.filter((it) => it.productId).map((it) => ({ productId: it.productId, variantId: it.variantId })));

      // 1. Revertir cada item (resta stock, restaura costo)
      for (const item of purchase.items) {
        await revertItemTx(tx, item, ctx);
      }

      // 2. Borrar productos creados según la decisión del admin
      const createdItems = purchase.items.filter((it) => it.createdProduct && it.productId);
      const { deleted, skippedDueToSales } = await deleteCreatedProductsTx(tx, createdItems, productDecisions);

      // 3. Borrar la compra (cascade borra los PurchaseItem)
      await tx.purchase.delete({ where: { id } });

      return { deleted, skippedDueToSales };
    }, TX_OPTS);

    // 4. Limpiar imágenes de los productos borrados (fuera de la transacción)
    for (const p of result.deleted) {
      await deleteProductImages(p.images);
    }

    // 5. Publicar u ocultar según el stock que quedó (los borrados ya no existen y se saltean solos)
    await syncPurchaseProducts(purchase.items);

    res.json({
      message: "Compra eliminada",
      deletedProducts: result.deleted.map((p) => p.id),
      skippedDueToSales: result.skippedDueToSales,
    });
  } catch (err) {
    console.error("Error al eliminar compra:", err);
    res.status(500).json({ error: "Error al eliminar compra" });
  }
};

module.exports = {
  getPurchases,
  getPurchaseById,
  createPurchase,
  updatePurchase,
  deletePurchase,
};
