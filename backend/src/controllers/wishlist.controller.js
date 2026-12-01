const prisma = require("../lib/prisma"); // cliente único (ver lib/prisma.js)
const { resolvePriceViewer, sanitizeProductForViewer } = require("../utils/productPrivacy");

// visibleFor: mismo criterio que getProducts (product.controller.js) — filtra el conteo de
// variantes según el tipo del cliente dueño de la wishlist.
const PRODUCT_SELECT = (visibleFor) => ({
  id: true,
  name: true,
  price: true,
  salePrice: true,
  wholesalePrice: true,
  wholesaleSalePrice: true,
  images: true,
  active: true,
  stock: true,
  stockUnlimited: true,
  // visibility: sanitizeProductForViewer la necesita para ocultar el precio de un producto que se
  // vende solo a mayoristas si lo tiene guardado alguien que no es mayorista.
  visibility: true,
  // currency y los tildes (01/12/2026): faltaban. Sin la moneda, un producto en dólares se mostraba en
  // Favoritos como si fueran pesos; sin los tildes, la tarjeta llamativa nunca se veía acá.
  currency: true,
  featured: true,
  onSale: true,
  hotSeller: true,
  uniqueDeal: true,
  // productHighlight de la categoría: la tarjeta llamativa que les pone a sus productos
  categories: { select: { id: true, name: true, slug: true, productHighlight: true } },
  // _count.variants: variantes ACTIVAS y VISIBLES para este cliente (para el texto del modal
  // "elegí opciones" vs "elegí cantidad" en ProductCard).
  _count: { select: { variants: { where: { active: true, visibility: { in: ["AMBOS", visibleFor] } } } } },
  // attributes: SIN filtrar por visibilidad — solo para derivar hasVariants (ver abajo).
  attributes: { select: { id: true } },
});

// GET /api/wishlist — devuelve los favoritos del cliente autenticado
const getWishlist = async (req, res) => {
  try {
    // Antes: visibleFor salía de req.user.type (el tipo guardado en el token al loguearse) y los
    // precios mayoristas viajaban siempre, también a un cliente minorista. Ahora el tipo se lee de
    // la base y los precios mayoristas solo van si la cuenta mayorista está aprobada.
    const viewer = await resolvePriceViewer(req, prisma);
    const visibleFor = viewer.isMayorista ? "MAYORISTA" : "MINORISTA";
    const items = await prisma.wishlist.findMany({
      where: { customerId: req.user.id },
      orderBy: { createdAt: "desc" },
      include: { product: { select: PRODUCT_SELECT(visibleFor) } },
    });
    res.json(items.map((i) => {
      const { attributes, ...product } = i.product;
      // hasVariants: si el producto usa variantes, sin importar si son visibles para este cliente.
      // Necesario porque product.stock (del padre) nunca refleja el stock real cuando hay variantes
      // — sin esta señal, ProductCard mostraba "Sin stock" en cualquier producto con variantes
      // guardado en favoritos (mismo bug que ya se corrigió en el listado del catálogo).
      return sanitizeProductForViewer(
        { ...product, hasVariants: Array.isArray(attributes) && attributes.length > 0 },
        viewer,
      );
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// POST /api/wishlist { productId } — agrega si no existe, no hace nada si ya está
const addToWishlist = async (req, res) => {
  const { productId } = req.body;
  if (!productId) return res.status(400).json({ error: "productId requerido" });
  try {
    await prisma.wishlist.upsert({
      where: { customerId_productId: { customerId: req.user.id, productId: Number(productId) } },
      update: {},
      create: { customerId: req.user.id, productId: Number(productId) },
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// DELETE /api/wishlist/:productId — elimina el favorito
const removeFromWishlist = async (req, res) => {
  const productId = Number(req.params.productId);
  try {
    await prisma.wishlist.deleteMany({
      where: { customerId: req.user.id, productId },
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

module.exports = { getWishlist, addToWishlist, removeFromWishlist };
