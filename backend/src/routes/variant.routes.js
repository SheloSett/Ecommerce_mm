const express = require("express");
const router  = express.Router();
// FIX seguridad: se agrega adminMiddleware a TODAS las rutas que mutan variantes/atributos.
// Antes solo tenían authMiddleware (token válido) → un cliente logueado podía cambiar precios,
// stock y costos de variantes, o borrarlas. GET /product/:id/attributes queda pública.
// GET /product/:id (variantes) ahora también es solo admin: exponía costos y precios mayoristas.
const { authMiddleware, adminMiddleware, requireAnyPermission } = require("../middleware/auth.middleware");
// Todo cambio de stock pasa por services/stock.service.js (ver ahí el porqué).
const stockService = require("../services/stock.service");
const { syncProductVisibility, adjustStock, recordRemoved, actorOf, REASONS } = stockService;
const { panelStockChange, panelStockOptions, stockNotice } = require("../utils/panelStock");
const { parseDepotBuffer, depotBufferAfter } = require("../utils/depotStock");

const prisma = require("../lib/prisma"); // cliente único (ver lib/prisma.js)

// Nota: ya no usamos multer para variantes — las imágenes de variantes son referencias a las
// fotos del producto principal (Cloudinary URLs). El admin elige cuál de las fotos del producto
// corresponde a cada variante. Esto evita duplicar imágenes en Cloudinary y permite que el
// carrusel del producto salte a la foto correcta cuando el cliente elige una variante.

// ── Atributos ─────────────────────────────────────────────────────────────────

// GET /api/variants/product/:productId/attributes
router.get("/product/:productId/attributes", async (req, res) => {
  try {
    const productId = parseInt(req.params.productId);
    const attrs = await prisma.productAttribute.findMany({
      where:   { productId },
      include: { values: { orderBy: { position: "asc" } } },
      orderBy: { position: "asc" },
    });
    res.json(attrs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al obtener atributos" });
  }
});

// POST /api/variants/product/:productId/attributes
router.post("/product/:productId/attributes", authMiddleware, adminMiddleware, requireAnyPermission("productos"), async (req, res) => {
  try {
    const productId = parseInt(req.params.productId);
    const { name, values = [], visibility } = req.body; // values: string[]; visibility opcional

    if (!name?.trim()) return res.status(400).json({ error: "El nombre es requerido" });

    // Validar visibility si vino
    const allowedVis = ["AMBOS", "MAYORISTA", "MINORISTA"];
    const vis = (visibility && allowedVis.includes(visibility)) ? visibility : "AMBOS";

    const attr = await prisma.productAttribute.create({
      data: {
        productId,
        name: name.trim(),
        visibility: vis,
        values: {
          create: values.map((v, i) => ({ value: String(v).trim(), position: i })),
        },
      },
      include: { values: { orderBy: { position: "asc" } } },
    });
    // Propagar visibility a todas las variantes del producto — así las queries existentes
    // (que filtran por variant.visibility) siguen funcionando sin cambios.
    await prisma.productVariant.updateMany({
      where: { productId },
      data: { visibility: vis },
    });
    res.status(201).json(attr);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al crear atributo" });
  }
});

// PUT /api/variants/attributes/:id  — renombrar atributo, reemplazar valores o cambiar visibility
router.put("/attributes/:id", authMiddleware, adminMiddleware, requireAnyPermission("productos"), async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { name, values, visibility } = req.body;

    const data = {};
    if (name?.trim()) data.name = name.trim();

    // Validar y aceptar visibility
    const allowedVis = ["AMBOS", "MAYORISTA", "MINORISTA"];
    if (visibility && allowedVis.includes(visibility)) {
      data.visibility = visibility;
    }

    if (Array.isArray(values)) {
      // Reemplazar todos los valores: borrar los anteriores y crear los nuevos
      await prisma.productAttributeValue.deleteMany({ where: { attributeId: id } });
      data.values = {
        create: values.map((v, i) => ({ value: String(v).trim(), position: i })),
      };
    }

    // Nombre anterior, para renombrarlo también en las variantes que ya existen (ver abajo)
    const before = data.name ? await prisma.productAttribute.findUnique({ where: { id } }) : null;

    const attr = await prisma.productAttribute.update({
      where:   { id },
      data,
      include: { values: { orderBy: { position: "asc" } } },
    });

    // Si cambió el nombre del atributo ("Color" → "Colores"), se cambia también dentro de cada variante.
    // Antes no: al regenerar (el panel regenera solo después de editar un atributo), ninguna variante
    // coincidía con el nombre nuevo, así que se borraban TODAS y se creaban de nuevo con stock 0: se
    // perdía el stock, el precio y el SKU de cada una.
    if (before && before.name !== attr.name) {
      const variants = await prisma.productVariant.findMany({ where: { productId: attr.productId } });
      for (const v of variants) {
        const combo = Array.isArray(v.combination) ? v.combination : [];
        if (!combo.some((c) => c.name === before.name)) continue;
        await prisma.productVariant.update({
          where: { id: v.id },
          data:  { combination: combo.map((c) => (c.name === before.name ? { ...c, name: attr.name } : c)) },
        });
      }
    }

    // Si se cambió visibility, propagar a todas las variantes del producto.
    // Las queries existentes filtran por variant.visibility, así que con esto siguen funcionando.
    if (data.visibility) {
      await prisma.productVariant.updateMany({
        where: { productId: attr.productId },
        data:  { visibility: data.visibility },
      });
    }

    res.json(attr);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al actualizar atributo" });
  }
});

// DELETE /api/variants/attributes/:id
router.delete("/attributes/:id", authMiddleware, adminMiddleware, requireAnyPermission("productos"), async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    await prisma.productAttribute.delete({ where: { id } });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al eliminar atributo" });
  }
});

// ── Variantes ─────────────────────────────────────────────────────────────────

// GET /api/variants/product/:productId
// Solo admin. Antes era pública y devolvía cada variante entera: costo, precios mayoristas,
// depósito y proveedor, para cualquiera. Solo la usa el panel (editor de variantes); la tienda
// recibe las variantes dentro de GET /api/products/:id, ya filtradas según quién pide.
router.get("/product/:productId", authMiddleware, adminMiddleware, requireAnyPermission("productos"), async (req, res) => {
  try {
    const productId = parseInt(req.params.productId);
    const variants  = await prisma.productVariant.findMany({
      where:   { productId },
      orderBy: { createdAt: "asc" },
    });
    res.json(variants);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al obtener variantes" });
  }
});

// POST /api/variants/product/:productId/generate
// Genera (o regenera) el set completo de variantes a partir del producto cartesiano de atributos.
// Las variantes existentes que coincidan en combination se mantienen (conservan stock/precio/sku).
// Las que ya no existen se eliminan; las nuevas se crean con stock 0.
router.post("/product/:productId/generate", authMiddleware, adminMiddleware, requireAnyPermission("productos"), async (req, res) => {
  try {
    const productId = parseInt(req.params.productId);

    const attrs = await prisma.productAttribute.findMany({
      where:   { productId },
      include: { values: { orderBy: { position: "asc" } } },
      orderBy: { position: "asc" },
    });

    if (attrs.length === 0) {
      return res.status(400).json({ error: "El producto no tiene atributos definidos" });
    }
    if (attrs.some((a) => a.values.length === 0)) {
      return res.status(400).json({ error: "Todos los atributos deben tener al menos un valor" });
    }

    // Producto cartesiano de todos los valores
    const combos = cartesian(attrs.map((a) => a.values.map((v) => ({ name: a.name, value: v.value }))));

    const existing = await prisma.productVariant.findMany({ where: { productId } });

    // Clave canónica para comparar combinaciones
    const comboKey = (combo) => combo.map((c) => `${c.name}::${c.value}`).sort().join("|");

    const existingMap = {};
    for (const v of existing) {
      existingMap[comboKey(v.combination)] = v;
    }

    const newKeys = new Set(combos.map(comboKey));
    const actor = actorOf(req.user);

    // Todo junto: o se regenera entero o no cambia nada. El stock que desaparece (variantes que se
    // borran, o el del producto cuando pasa a tener variantes) queda anotado en el historial: antes se
    // perdía sin rastro.
    await stockService.transaction(async (tx) => {
      // Eliminar las que ya no corresponden
      const toDelete = existing.filter((v) => !newKeys.has(comboKey(v.combination)));
      if (toDelete.length > 0) {
        // Releídas dentro de la transacción: el número que se anota es el de este momento
        const fresh = await tx.productVariant.findMany({ where: { id: { in: toDelete.map((v) => v.id) } } });
        for (const v of fresh) {
          if (!v.stockUnlimited && v.stock > 0) {
            await recordRemoved({ productId, variantId: v.id, stock: v.stock, actor, note: "Variante eliminada al regenerar las variantes", tx });
          }
        }
        await tx.productVariant.deleteMany({ where: { id: { in: toDelete.map((v) => v.id) } } });
      }

      // Crear las que son nuevas
      const toCreate = combos.filter((c) => !existingMap[comboKey(c)]);
      if (toCreate.length > 0) {
        await tx.productVariant.createMany({
          data: toCreate.map((combination) => ({ productId, combination })),
        });
        // Primera vez que se generan variantes: resetear product.stock a 0.
        // A partir de ahora el stock real está por variante — el campo del producto es solo la suma.
        // Antes: prisma.product.update({ data: { stock: 0 } }), sin rastro de lo que había.
        if (existing.length === 0) {
          await adjustStock({
            productId, setTo: 0, reason: REASONS.VARIANTES, actor, tx,
            note: "El stock pasa a cargarse por variante", respectUnlimited: false, visibility: "none",
          });
        }
      }
    });

    const variants = await prisma.productVariant.findMany({
      where:   { productId },
      orderBy: { createdAt: "asc" },
    });
    res.json(variants);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al generar variantes" });
  }
});

// PUT /api/variants/:id  — actualizar stock, precios, sku, imágenes y visibilidad de una variante.
// Precios:
//   - price / salePrice           → para minoristas (visibility MINORISTA o AMBOS)
//   - wholesalePrice / wholesaleSalePrice → para mayoristas (visibility MAYORISTA o AMBOS)
// La imagen es una URL (de las fotos del producto principal) o null para limpiarla.
router.put("/:id", authMiddleware, adminMiddleware, requireAnyPermission("productos"), async (req, res) => {
  try {
    const id   = parseInt(req.params.id);
    const {
      stock, stockUnlimited,
      price, salePrice, wholesalePrice, wholesaleSalePrice,
      // `currency` ya NO se desestructura del body: la moneda es del producto, no de la variante
      // (ver ProductVariant.currency en schema.prisma, deprecada). Antes: cost, currency, sku, ...
      cost, sku, active, image, images, videos, visibility,
      module, shelf, // ubicación en depósito a nivel variante (override del producto)
      supplierId,    // proveedor a nivel variante (override del producto; vacío → usa el del producto)
      priceTiers, wholesalePriceTiers, // descuentos por cantidad PROPIOS de la variante
    } = req.body;

    // Helper para parsear precios: null/empty string → null, valor numérico → float
    const parsePrice = (v) => (v === "" || v === null || v === undefined) ? undefined : parseFloat(v);

    // Helper para parsear tiers: [{minQty, price}] con enteros/floats válidos y >0, ordenados por minQty.
    // undefined (no enviado) → no tocar; array vacío o inválido → [] (sin descuentos por cantidad).
    const parseTiers = (raw) => {
      if (raw === undefined) return undefined;
      if (!Array.isArray(raw)) return [];
      return raw
        .map((t) => ({ minQty: parseInt(t?.minQty), price: parseFloat(t?.price) }))
        .filter((t) => Number.isFinite(t.minQty) && t.minQty > 0 && Number.isFinite(t.price) && t.price > 0)
        .sort((a, b) => a.minQty - b.minQty);
    };

    const data = {};
    // El stock no va en este update: pasa por el servicio de stock, como diferencia con lo que mostraba
    // el editor (ver utils/panelStock.js). Antes: if (stock !== undefined) data.stock = parseInt(stock);
    const stockChange = panelStockChange(stock, req.body.stockBase);
    const stockOp = panelStockOptions(stockChange);
    if (stockUnlimited !== undefined) data.stockUnlimited = stockUnlimited === "true" || stockUnlimited === true;
    // "Se consigue del proveedor" (10/12/2026, utils/depotStock.js): ∞ que cuenta lo del depósito
    const depotAsked = parseDepotBuffer(req.body.depotBuffer);
    if (depotAsked.error) return res.status(400).json({ error: depotAsked.error });
    if (stockUnlimited !== undefined || depotAsked.value !== undefined) {
      const current = await prisma.productVariant.findUnique({ where: { id }, select: { stockUnlimited: true, depotBuffer: true } });
      if (!current) return res.status(404).json({ error: "Variante no encontrada" });
      data.depotBuffer = depotBufferAfter({ unlimitedAfter: data.stockUnlimited ?? current.stockUnlimited, asked: depotAsked.value, current: current.depotBuffer });
    }
    if (price              !== undefined) data.price              = price              === "" || price              === null ? null : parseFloat(price);
    if (salePrice          !== undefined) data.salePrice          = salePrice          === "" || salePrice          === null ? null : parseFloat(salePrice);
    if (wholesalePrice     !== undefined) data.wholesalePrice     = wholesalePrice     === "" || wholesalePrice     === null ? null : parseFloat(wholesalePrice);
    if (wholesaleSalePrice !== undefined) data.wholesaleSalePrice = wholesaleSalePrice === "" || wholesaleSalePrice === null ? null : parseFloat(wholesaleSalePrice);
    if (cost           !== undefined) data.cost           = cost  === "" || cost  === null ? null : parseFloat(cost);
    // COMENTADO: la variante ya no tiene moneda propia. Si el body trae `currency` se IGNORA en
    // silencio — no se escribe la columna. Dejarlo activo permitiría reintroducir el problema que
    // motivó el cambio (variante con moneda propia pero precio heredado del padre → el número del
    // padre se cobraba en la otra moneda). La moneda se cambia desde el producto.
    // if (currency       !== undefined) data.currency       = (currency === "" || currency === null) ? null : currency;
    if (sku            !== undefined) data.sku            = sku || null;
    if (active         !== undefined) data.active         = active === "true" || active === true;
    // Visibilidad: validar contra el enum CustomerVisibility
    if (visibility     !== undefined) {
      const allowed = ["AMBOS", "MAYORISTA", "MINORISTA"];
      if (!allowed.includes(visibility)) {
        return res.status(400).json({ error: "visibility inválida (debe ser AMBOS, MAYORISTA o MINORISTA)" });
      }
      data.visibility = visibility;
    }
    // image (legado, una sola foto) y images (array, múltiples). El admin nuevo manda images.
    if (image          !== undefined) data.image          = image || null;
    if (images         !== undefined) data.images         = Array.isArray(images) ? images.filter(Boolean) : [];
    // videos: mismo criterio que images — referencias a los videos del producto padre, no archivos
    if (videos         !== undefined) data.videos         = Array.isArray(videos) ? videos.filter(Boolean) : [];
    // Ubicación en depósito: vacío → null (para que el fallback al producto funcione con ??)
    if (module         !== undefined) data.module         = module ? String(module).trim() : null;
    if (shelf          !== undefined) data.shelf          = shelf  ? String(shelf).trim()  : null;
    // Proveedor por variante: vacío → null (usa el del producto padre)
    if (supplierId     !== undefined) data.supplierId     = supplierId ? parseInt(supplierId) : null;
    // Descuentos por cantidad propios de la variante (los del producto NO se heredan si hay variantes)
    const parsedTiers = parseTiers(priceTiers);
    if (parsedTiers !== undefined) data.priceTiers = parsedTiers;
    const parsedWholesaleTiers = parseTiers(wholesalePriceTiers);
    if (parsedWholesaleTiers !== undefined) data.wholesalePriceTiers = parsedWholesaleTiers;

    // Stock primero y después el resto, en la misma transacción (la respuesta ya trae el stock nuevo).
    let stockResult = null;
    const variant = await stockService.transaction(async (tx) => {
      if (stockOp) {
        stockResult = await adjustStock({
          variantId: id, ...stockOp, reason: REASONS.AJUSTE, actor: actorOf(req.user),
          tx, respectUnlimited: false, visibility: "none",
        });
      }
      return tx.productVariant.update({ where: { id }, data });
    });
    if (stock !== undefined || stockUnlimited !== undefined) {
      await syncProductVisibility(variant.productId);
    }
    const notice = stockNotice(stockChange, stockResult);
    res.json(notice ? { ...variant, stockNotice: notice } : variant);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al actualizar variante" });
  }
});

// GET /api/variants/suggestions  — sugerencias de atributos/valores ya usados en otros productos
// Devuelve { names: [...], valuesByName: { name: [valores] } } para autocomplete en el admin.
router.get("/suggestions", authMiddleware, adminMiddleware, requireAnyPermission("productos"), async (_req, res) => {
  try {
    const attrs = await prisma.productAttribute.findMany({
      include: { values: { select: { value: true } } },
      orderBy: { name: "asc" },
    });
    // Deduplicar nombres (case-insensitive) y agrupar valores únicos por nombre
    const namesSet = new Set();
    const valuesByName = {};
    for (const a of attrs) {
      const key = a.name.trim();
      if (!key) continue;
      namesSet.add(key);
      if (!valuesByName[key]) valuesByName[key] = new Set();
      for (const v of a.values) {
        if (v.value?.trim()) valuesByName[key].add(v.value.trim());
      }
    }
    // Convertir Sets a arrays ordenados
    const result = {
      names: Array.from(namesSet).sort((a, b) => a.localeCompare(b)),
      valuesByName: Object.fromEntries(
        Object.entries(valuesByName).map(([k, set]) => [k, Array.from(set).sort((a, b) => a.localeCompare(b))])
      ),
    };
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al obtener sugerencias" });
  }
});

// DELETE /api/variants/product/:productId/all  — eliminar todas las variantes y atributos del producto
router.delete("/product/:productId/all", authMiddleware, adminMiddleware, requireAnyPermission("productos"), async (req, res) => {
  try {
    const productId = parseInt(req.params.productId);
    const actor = actorOf(req.user);
    // El stock de las variantes que se borran queda anotado en el historial (antes se perdía sin rastro).
    await stockService.transaction(async (tx) => {
      const variants = await tx.productVariant.findMany({ where: { productId } });
      for (const v of variants) {
        if (!v.stockUnlimited && v.stock > 0) {
          await recordRemoved({ productId, variantId: v.id, stock: v.stock, actor, note: "Se borraron todas las variantes", tx });
        }
      }
      await tx.productVariant.deleteMany({ where: { productId } });
      await tx.productAttribute.deleteMany({ where: { productId } });
    });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Error al eliminar variantes" });
  }
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function cartesian(arrays) {
  return arrays.reduce(
    (acc, arr) => acc.flatMap((combo) => arr.map((item) => [...combo, item])),
    [[]]
  );
}

module.exports = router;
