const crypto = require("crypto");
const bcrypt = require("bcryptjs");
// Prisma.DbNull: para vaciar una columna Json (Order.promoRule) al sacarle la promo a un pedido
const { Prisma } = require("@prisma/client");
const { pushToClient } = require("../sse/notificationSSE");
// Todo cambio de stock pasa por services/stock.service.js (ver ahí el porqué). La publicación
// automática según el stock también vive ahí. Antes: require("./product.controller").
const stockService = require("../services/stock.service");
const { isCounted, isPlainUnlimited } = require("../utils/depotStock");
const { syncProductVisibility, adjustStock, sortUnits, lockUnits, actorOf, REASONS } = stockService;
const { uploadBuffer } = require("../config/cloudinary");
const { resolvePriceViewer, sanitizeProductForViewer } = require("../utils/productPrivacy");
const { removeOrderedItemsFromCart } = require("../utils/cartCleanup");
const { customerFromToken } = require("../middleware/auth.middleware");
const { isDay, arDayStart, arDayEnd } = require("../utils/arDates");
const { saleDateFrom } = require("../utils/saleDate"); // la fecha de una venta cargada o modificada a mano (14/12/2026)
// Meta (Facebook / Instagram): datos del navegador al comprar + aviso de compra a la API de conversiones
const { browserDataFromRequest, sendPurchaseEvent } = require("../services/meta.service");

// Dado un array de tiers y una cantidad, devuelve el precio del tier correspondiente.
// Los tiers son [{ minQty, price }] ordenados por minQty asc.
// Se aplica el tier con mayor minQty que no supere la cantidad pedida.
// Si no hay tiers o ninguno aplica, retorna null (usar precio normal).
function applyPriceTier(tiers, quantity) {
  if (!tiers || !Array.isArray(tiers) || tiers.length === 0) return null;
  let tierPrice = null;
  for (const tier of tiers) {
    // parseFloat: los tiers guardados antes de la corrección pueden ser strings
    if (quantity >= parseFloat(tier.minQty)) tierPrice = parseFloat(tier.price);
  }
  return tierPrice;
}
const {
  sendOrderConfirmationToCustomer,
  sendOrderNotificationToAdmin,
  sendCotizacionToCustomer,
  sendCotizacionToAdmin,
  sendACConvenirToCustomer,
  sendACConvenirToAdmin,
  sendOrderPaymentStatusEmail,
  sendOrderFulfillmentEmail,
  sendPasswordResetEmail,
} = require("../services/email.service");
// WhatsApp de avisos por Evolution (25/11/2026): pedido nuevo a la tienda y estado al cliente
const { notifyNewOrderWhatsapp, notifyOrderStatusWhatsapp } = require("../services/whatsapp.service");

const prisma = require("../lib/prisma"); // cliente único (ver lib/prisma.js)
// Cálculo de precio unitario efectivo (variante > producto por grupo + tiers), compartido con el carrito.
const { effectiveUnitPrice, effectiveCurrency } = require("../utils/pricing");
const { findCustomerByEmail } = require("../utils/email");
const { computeOrderTotals } = require("../utils/orderTotals");
const { resolveOrderShipping } = require("../services/shipping.service");
// Descuento por monto de compra (Black Friday): qué promo vigente le toca a un pedido
const { promoForOrder } = require("../services/cartPromo.service");
const { reportError } = require("../services/errorAlerts.service");

// promoForOrder, pero si no se pudieron leer las promos responde 503 "probá de nuevo" y devuelve
// { sent: true } (el que llama corta ahí). Antes un error de lectura se tomaba como "no hay promo": el
// pedido salía sin el descuento que el cliente vio en el carrito (01/12/2026, ver cartPromo.service).
async function promoOr503(res, args) {
  try {
    return { promo: await promoForOrder(args) };
  } catch (err) {
    if (err?.code !== "PROMOS_UNAVAILABLE") throw err;
    res.status(503).json({ error: err.message });
    return { sent: true };
  }
}

// Datos del proveedor que viajan en los pedidos del panel (producto y variante). La orden de compra
// imprime la calle y el teléfono junto al nombre. Antes solo iban id y nombre, y para que la
// dirección saliera impresa la estaban escribiendo dentro del nombre del proveedor.
const SUPPLIER_SELECT = { id: true, name: true, street: true, phone: true };

// Adjunta a cada item los datos EN VIVO de su variante actual: ubicación (module/shelf),
// costo e imágenes. A diferencia del precio o la etiqueta de variante (que se congelan al
// momento del pedido para historial), estos datos los queremos actualizados: la ubicación
// cambia al reordenar el depósito y el costo/foto sirven para la orden de compra al proveedor.
// No usamos relación/FK en OrderItem.variantId porque las variantes se regeneran/borran y
// referencias colgantes romperían la constraint; resolvemos con una query batcheada por variantId.
// El frontend usa fallback por campo, ej: item.variant?.module ?? item.product?.module.
// Solo se usa en endpoints admin (getOrders / getOrder).
async function attachVariantDetails(orders) {
  const list = Array.isArray(orders) ? orders : [orders];
  const variantIds = [...new Set(
    list.flatMap((o) => (o.items || []).map((i) => i.variantId).filter(Boolean))
  )];
  if (variantIds.length === 0) return;
  const variants = await prisma.productVariant.findMany({
    where:  { id: { in: variantIds } },
    // supplier: proveedor por variante (override del producto) — lo usa la orden de compra
    // para agrupar por el proveedor real de la variante cuando lo tiene.
    // Antes: select: { id: true, module: true, shelf: true, cost: true, images: true },
    // sku: se muestra en el detalle del pedido cuando la línea no lo guardó al venderse (variantSku)
    select: { id: true, sku: true, module: true, shelf: true, cost: true, images: true, supplier: { select: SUPPLIER_SELECT } },
  });
  const map = {};
  // Antes: map[v.id] = { module: v.module, shelf: v.shelf, cost: v.cost, images: v.images };
  for (const v of variants) map[v.id] = { sku: v.sku, module: v.module, shelf: v.shelf, cost: v.cost, images: v.images, supplier: v.supplier };
  for (const o of list) {
    for (const i of (o.items || [])) {
      if (i.variantId && map[i.variantId]) i.variant = map[i.variantId];
    }
  }
}

// Reconstruye un "product" mínimo desde el snapshot (productName/productImage) cuando el producto fue
// borrado y su productId quedó en null. Así TODAS las vistas de órdenes siguen mostrando nombre + foto
// (leen item.product?.name / images) sin necesidad de tocar el frontend. Acepta una orden o un array.
function hydrateDeletedProducts(orders) {
  const list = Array.isArray(orders) ? orders : [orders];
  for (const o of list) {
    for (const i of (o?.items || [])) {
      if (i && !i.product && i.productName) {
        i.product = {
          id:     null,
          name:   i.productName,
          images: i.productImage ? [i.productImage] : [],
          active: false,
        };
      }
    }
  }
  return orders;
}

// Pedidos que se le devuelven AL CLIENTE (Mis pedidos). Antes iban con cada línea entera: el `cost`
// de la línea (lo que se le paga al proveedor) y, en el producto, los precios mayoristas aunque el
// cliente fuera minorista. Se saca el costo siempre y los precios mayoristas según quién pide.
//
// Un producto que se vende solo a mayoristas, en el pedido de alguien que no lo es, sale además
// con active: false. En "Mis pedidos" `active` significa "se puede volver a comprar": así la
// pantalla lo marca "Producto no disponible" y "Repetir pedido" lo saltea, como con un producto
// despublicado. Sin esto, el carrito lo rechaza y "Repetir pedido" fallaba entero.
function sanitizeOrdersForCustomer(orders, viewer) {
  const list = Array.isArray(orders) ? orders : [orders];
  for (const o of list) {
    if (!Array.isArray(o?.items)) continue;
    // supplierId: proveedor interno de la línea (ver OrderItem.supplierId), tampoco es para el cliente.
    o.items = o.items.map(({ cost, supplierId, ...item }) => {
      const product = item.product ? sanitizeProductForViewer(item.product, viewer) : item.product;
      if (product?.priceHidden) product.active = false;
      return { ...item, product };
    });
  }
  return orders;
}

// Forma del producto que se devuelve al MUTAR ítems de una orden (updateOrderItem / deleteOrderItem /
// addItemToOrder). Tiene que traer los MISMOS campos que getOrders, porque el panel de cotizaciones
// reemplaza la orden en memoria con esta respuesta: si faltan slug/supplier, al cliente se le "borra"
// el proveedor de todos los ítems y la lista (que se ordena por proveedor) se reacomoda sola.
// Antes cada endpoint hacía: product: { select: { id: true, name: true, images: true } }
// cost/currency (26/11/2026): para avisar en la cotización cuando el costo supera el precio de venta (las
// ventas de la web no guardan el costo en la línea: sale del producto). Rutas solo para el admin.
const ORDER_ITEM_PRODUCT_SELECT = {
  id: true, name: true, images: true, module: true, shelf: true,
  slug: true, supplierId: true, cost: true, currency: true,
  supplier: { select: SUPPLIER_SELECT },
};

// Include estándar para devolver una orden completa desde los endpoints de edición de ítems.
// orderBy id asc: sin esto Prisma no garantiza el orden de los ítems y el panel los veía "saltar".
const ORDER_WITH_ITEMS_INCLUDE = {
  items: {
    // supplier: proveedor elegido para la línea en "Modificar pedido" (null = el del producto)
    include: { product: { select: ORDER_ITEM_PRODUCT_SELECT }, supplier: { select: SUPPLIER_SELECT } },
    orderBy: { id: "asc" },
  },
  coupon: { select: { code: true, discountType: true, discountValue: true } },
};

// Registra el uso del cupon de una orden recien APROBADA (pago confirmado). Idempotente: si ya
// existe un registro para esa orden, no crea otro (protege ante webhooks repetidos de MP o doble
// cambio de estado). Se llama desde updateOrderStatus y desde el webhook cuando la orden pasa a
// APPROVED. Antes el uso se registraba al crear la orden, y un pago fallido/abandonado lo consumia.
// client: la transacción del cambio de estado (01/12/2026). Antes iba aparte y con el error tragado
// ("no bloquear la aprobación"): si fallaba, el pedido quedaba aprobado con descuento y el uso no se
// contaba nunca, así que un cupón de un solo uso se podía volver a usar. Ahora, si falla, no se aprueba.
async function recordCouponUsageOnApproval(orderId, client = prisma) {
  const order = await client.order.findUnique({
    where:  { id: orderId },
    select: { couponId: true, customerEmail: true },
  });
  if (!order?.couponId) return; // la orden no usó cupón
  const already = await client.couponUsage.findFirst({ where: { orderId } });
  if (already) return; // ya registrado (webhook/estado repetido)
  await client.couponUsage.create({
    data: {
      couponId:      order.couponId,
      orderId,
      customerEmail: (order.customerEmail || "").toLowerCase(),
    },
  });
  // Antes todo iba en try { ... } catch (e) { console.error("recordCouponUsageOnApproval error:", e.message); }
}

// GET /api/orders - Listar órdenes (solo admin)
async function getOrders(req, res) {
  try {
    const { status, paymentMethod, page = 1, limit = 20, search, sortOrder, customerType } = req.query;

    const where = {};
    if (status) where.status = status;
    if (paymentMethod) {
      where.paymentMethod = paymentMethod; // Filtro por método de pago (ej: COTIZACION)
      // Las cotizaciones abonadas (APPROVED) ya aparecen en "Todos los pedidos",
      // así que las excluimos del panel de cotizaciones para no duplicarlas.
      if (paymentMethod === "COTIZACION" && !status) {
        where.status = { not: "APPROVED" };
      }
    }

    // Búsqueda por nombre de cliente o número de orden
    if (search && search.trim()) {
      const trimmed = search.trim();
      const searchNum = parseInt(trimmed);
      where.OR = [
        { customerName: { contains: trimmed, mode: "insensitive" } },
        // Si el texto es un número, buscar también por ID de orden
        ...(!isNaN(searchNum) ? [{ id: searchNum }] : []),
      ];
    }

    // Filtro por tipo de cliente (MINORISTA / MAYORISTA)
    if (customerType && ["MINORISTA", "MAYORISTA"].includes(customerType)) {
      where.customerType = customerType;
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Ordenamiento por fecha: "asc" = más viejo primero, "desc" (default) = más nuevo primero
    const orderDirection = sortOrder === "asc" ? "asc" : "desc";

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: {
          items: {
            include: {
              // module/shelf: ubicación en depósito — se imprime en la orden desde el listado (ruta admin-only)
              // slug: para linkear al detalle PÚBLICO del producto desde la cotización
              // supplier: proveedor del producto — se muestra y se puede cambiar desde la cotización
              // Antes: product: { select: { id: true, name: true, images: true, module: true, shelf: true } },
              // cost/currency: aviso de costo mayor que el precio en la cotización (26/11/2026). Igual que
              // ORDER_ITEM_PRODUCT_SELECT (los dos tienen que traer los mismos campos).
              product: {
                select: {
                  id: true, name: true, images: true, module: true, shelf: true,
                  slug: true, supplierId: true, cost: true, currency: true,
                  supplier: { select: SUPPLIER_SELECT },
                },
              },
              // proveedor elegido para la línea en "Modificar pedido" (null = el del producto)
              supplier: { select: SUPPLIER_SELECT },
            },
            // Orden estable de los ítems: sin orderBy Prisma no garantiza el orden y la lista de la
            // cotización podía salir distinta en cada recarga (ítems que "saltan" de lugar).
            orderBy: { id: "asc" },
          },
          // Incluir datos del cupón para mostrar en detalle y en impresión
          coupon: { select: { code: true, discountType: true, discountValue: true } },
        },
        orderBy: { createdAt: orderDirection },
        skip,
        take: parseInt(limit),
      }),
      prisma.order.count({ where }),
    ]);

    // Adjuntar datos de variante (en vivo) para la impresión desde el listado
    await attachVariantDetails(orders);
    // Reconstruir el producto desde el snapshot en ítems cuyo producto fue borrado
    hydrateDeletedProducts(orders);

    res.json({
      orders,
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error("getOrders error:", err);
    res.status(500).json({ error: "Error al obtener órdenes" });
  }
}

// GET /api/orders/:id - Obtener una orden
async function getOrder(req, res) {
  try {
    const { id } = req.params;

    const order = await prisma.order.findUnique({
      where: { id: parseInt(id) },
      include: {
        items: {
          include: {
            // module/shelf: ubicación en depósito (impresión de separación).
            // cost/supplier: para la orden de compra al proveedor. Esta ruta es admin-only.
            // currency: moneda EN LA QUE ESTÁ CARGADO product.cost. Hace falta para que el panel
            // pueda aplicar el mismo criterio que costoMaestroEnMoneda(): el costo maestro solo se
            // suma si está en la misma moneda que la línea vendida, para no mezclar pesos y dólares.
            // Antes: ... shelf: true, cost: true, supplier: ...
            // sku: se muestra en la lista de productos del detalle.
            product: { select: { id: true, name: true, sku: true, images: true, module: true, shelf: true, cost: true, currency: true, ivaRate: true, supplier: { select: SUPPLIER_SELECT } } },
            // proveedor elegido para la línea en "Modificar pedido" (null = el de la variante o del producto)
            supplier: { select: SUPPLIER_SELECT },
          },
        },
        // Incluir cupón para mostrarlo en el detalle de la orden en el panel admin
        coupon: { select: { code: true, discountType: true, discountValue: true } },
      },
    });

    if (!order) {
      return res.status(404).json({ error: "Orden no encontrada" });
    }

    // Adjuntar datos de variante (en vivo) para la impresión del detalle y la orden de compra
    await attachVariantDetails(order);
    hydrateDeletedProducts(order); // reconstruir producto borrado desde el snapshot

    res.json(order);
  } catch (err) {
    console.error("getOrder error:", err);
    res.status(500).json({ error: "Error al obtener la orden" });
  }
}

// POST /api/orders - Crear orden (desde el checkout público)
// ── Pedidos repetidos por doble envío (26/11/2026) ──────────────────────────────
// La clienta vio dos cotizaciones idénticas seguidas (#280 y #281): el mismo envío llegó dos veces (doble
// clic en "Confirmar" antes de que el botón se desactivara). Ver utils/orderDedup.js. Ahora:
//   1) si el mismo pedido llega mientras el primero se está creando, espera y responde ese mismo pedido;
//   2) si llega hasta 2 minutos después (dos pestañas, el celular reintentó), responde el que ya existe.
// En los dos casos el cliente ve un solo pedido y no salen emails repetidos. Lo de antes de este control
// (createOrderInner) no cambió.
const { fingerprint: orderFingerprint, DEDUP_WINDOW_MS } = require("../utils/orderDedup");
const inFlightOrders = new Map(); // huella → Promise<lo que se le respondió al primero (el pedido) | null>

async function createOrder(req, res) {
  const { customerEmail, paymentMethod, items } = req.body || {};
  const fp = orderFingerprint({ email: customerEmail, paymentMethod, items });
  if (!fp) return createOrderInner(req, res);

  if (inFlightOrders.has(fp)) {
    const first = await inFlightOrders.get(fp);
    if (first) {
      console.warn(`[PEDIDO] Llegó dos veces el pedido #${first.id} (doble envío): se responde el mismo`);
      return res.status(201).json(first);
    }
  }
  // Se anota ANTES de cualquier await: si no, dos envíos simultáneos pasarían los dos este control.
  let release;
  inFlightOrders.set(fp, new Promise((r) => { release = r; }));
  let created = null;
  try {
    // Si esta consulta falla por lo que sea, se sigue sin el control: nunca frena un pedido.
    let recent = [];
    try {
      recent = await prisma.order.findMany({
        where: {
          customerEmail: { equals: String(customerEmail).trim(), mode: "insensitive" },
          createdAt: { gte: new Date(Date.now() - DEDUP_WINDOW_MS) },
          status: { notIn: ["CANCELLED", "REJECTED"] },
        },
        include: { items: { include: { product: { select: { id: true, name: true, images: true } } } }, coupon: { select: { code: true } } },
        orderBy: { createdAt: "desc" },
        take: 5,
      });
    } catch (err) {
      console.error("[PEDIDO] No se pudo revisar si el pedido estaba repetido:", err.message);
    }
    const dup = recent.find((o) => orderFingerprint({ email: o.customerEmail, paymentMethod: o.paymentMethod, items: o.items }) === fp);
    if (dup) {
      console.warn(`[PEDIDO] El pedido #${dup.id} llegó de nuevo a los ${Math.round((Date.now() - dup.createdAt) / 1000)} s: se responde el mismo`);
      created = sanitizeOrdersForCustomer({ ...dup });
      return res.status(201).json(created);
    }
    // Se guarda lo que createOrderInner le responde al cliente, para dárselo igual al envío repetido
    const json = res.json.bind(res);
    res.json = (body) => {
      // Un pedido creado trae id; los errores son { error }. (No se mira res.statusCode: no depende de Express.)
      if (body?.id && !body.error) created = body;
      return json(body);
    };
    return await createOrderInner(req, res);
  } finally {
    release(created);
    inFlightOrders.delete(fp);
  }
}

// Antes se llamaba createOrder (ver el control de arriba)
async function createOrderInner(req, res) {
  try {
    const { customerName, customerEmail, customerPhone, items, paymentMethod, customerId, couponCode, wantsInvoice, customerNote, shippingMethod, shippingAddress, shippingCost, sessionId, metaBrowser } = req.body;
    // Meta: cookies del Pixel (_fbp/_fbc) + IP + navegador del cliente al momento de comprar. Se
    // guardan en el pedido para que el Purchase que manda el servidor al aprobarse el pago se pueda
    // atribuir al anuncio. null si el Pixel no está activo o no vino nada. Ver services/meta.service.js.
    const metaBrowserData = browserDataFromRequest(req, metaBrowser);
    // sessionId: id anónimo del navegador (el mismo que registra vistas y búsquedas en store_events).
    // Solo se guarda si tiene la forma esperada; sirve para medir conversión vista → compra en Analíticas.
    const trackingSessionId = typeof sessionId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(sessionId) ? sessionId : null;

    if (!customerName || !customerEmail || !items || items.length === 0) {
      return res.status(400).json({ error: "Datos de la orden incompletos" });
    }

    // Métodos de pago válidos; MERCADOPAGO es el default si no se especifica.
    // A_CONVENIR se resuelve MÁS ABAJO (server-side, después de conocer los ítems) — no se confía
    // en lo que mande el cliente para esto, igual que isMayorista tampoco se confía del cliente.
    const validMethods = ["MERCADOPAGO", "EFECTIVO", "TRANSFERENCIA", "COTIZACION", "A_CONVENIR"];
    let method = paymentMethod && validMethods.includes(paymentMethod) ? paymentMethod : "MERCADOPAGO";

    // Verificar stock y calcular total
    let total = 0;
    const orderItems = [];
    const itemHasVariants = {}; // productId -> bool: si el producto tiene variantes activas

    // Quién compra sale SOLO del token, que lo firma el servidor. Antes salía del customerId del body
    // o, si no venía, del email del body: mandando el id (son correlativos) o el email de un
    // mayorista, cualquiera compraba a precio mayorista —incluso con la cuenta rechazada— y el pedido
    // quedaba en la cuenta de esa persona. Sin token, el pedido es de un invitado minorista.
    // Antes:
    // let registeredCustomer = null;
    // if (customerId) {
    //   registeredCustomer = await prisma.customer.findUnique({ where: { id: parseInt(customerId) }, select: { type: true } });
    // }
    // if (!registeredCustomer && customerEmail) {
    //   registeredCustomer = await prisma.customer.findFirst({
    //     where: { email: { equals: customerEmail, mode: "insensitive" } }, select: { type: true },
    //   });
    // }
    // const isMayorista = registeredCustomer?.type === "MAYORISTA";
    // Cliente de una sesión VIGENTE (ver customerFromToken: cuenta existente, no rechazada y con el
    // contador de sesión al día). Antes: customerIdFromToken(req) + findUnique, solo con la firma.
    const registeredCustomer = await customerFromToken(req);
    // El checkout manda customerId cuando hay alguien logueado. Si el token no lo respalda (sesión
    // vencida, o un id ajeno), se corta acá en vez de crear el pedido como invitado y a otro precio:
    // con el 401 el navegador lo manda a iniciar sesión de nuevo.
    if (customerId && registeredCustomer?.id !== parseInt(customerId)) {
      return res.status(401).json({ error: "Tu sesión venció. Volvé a iniciar sesión para terminar la compra." });
    }
    // Mismo criterio que los precios del catálogo (productPrivacy.resolvePriceViewer): mayorista APROBADO.
    const isMayorista = registeredCustomer?.type === "MAYORISTA" && registeredCustomer?.status === "APPROVED";

    for (const item of items) {
      // validateOrder ya exige un entero entre 1 y 9999; acá se asegura que viaje como número.
      const qty = parseInt(item.quantity);
      const product = await prisma.product.findUnique({
        where: { id: parseInt(item.productId) },
      });

      if (!product || !product.active) {
        return res.status(400).json({ error: `Producto no disponible: ${item.productId}` });
      }

      // Un producto que se vende SOLO a mayoristas no se le vende a nadie más. Antes nada lo
      // impedía: un minorista que entraba por link directo lo compraba a `price`, que en esos
      // productos es el precio mayorista (el panel lo copia ahí). Las cotizaciones ya lo
      // validaban (updateMyQuoteItems); ahora también el checkout.
      if (product.visibility === "MAYORISTA" && !isMayorista) {
        return res.status(400).json({
          error: `"${product.name}" es exclusivo para clientes mayoristas. Sacalo del carrito para continuar.`,
        });
      }

      // Determinar si el producto tiene variantes activas para el control de stock
      const activeVariants = await prisma.productVariant.findMany({
        where: { productId: product.id, active: true },
        select: { stock: true, stockUnlimited: true, visibility: true },
      });
      const productHasVariants = activeVariants.length > 0;
      itemHasVariants[product.id] = productHasVariants;

      // Si el item tiene variante, traerla ANTES del cálculo de precio (precios/ofertas/tiers propios).
      // Tiene que ser de ESTE producto, estar activa y poder vendérsele a este cliente. Antes se
      // buscaba solo por id: con el productId de una notebook y el variantId de un cable, la notebook
      // salía al precio del cable, con la etiqueta que mandara el navegador, y al aprobarse el pago
      // el stock bajaba del cable. Mismo criterio que la venta manual (createManualOrder).
      let selectedVariant = null;
      let variantLabel = null;
      if (item.variantId) {
        selectedVariant = await prisma.productVariant.findUnique({
          where: { id: parseInt(item.variantId) },
          select: {
            productId: true, active: true, visibility: true, combination: true, stock: true, stockUnlimited: true,
            sku: true, price: true, salePrice: true, wholesalePrice: true, wholesaleSalePrice: true,
            priceTiers: true, wholesalePriceTiers: true, currency: true,
          },
        });
        if (
          !selectedVariant ||
          selectedVariant.productId !== product.id ||
          !selectedVariant.active ||
          (selectedVariant.visibility === "MAYORISTA" && !isMayorista)
        ) {
          return res.status(400).json({
            error: `La opción elegida de "${product.name}" ya no está disponible. Sacala del carrito y volvé a elegirla.`,
          });
        }
        // La etiqueta se arma acá, con el mismo formato que la tienda ("Color: Negro / Talle: M").
        // Antes: variantLabel: item.variantLabel || null — texto libre del navegador.
        const combo = Array.isArray(selectedVariant.combination) ? selectedVariant.combination : [];
        variantLabel = combo.map((c) => `${c.name}: ${c.value}`).join(" / ") || null;
      } else if (method !== "COTIZACION") {
        // Una compra directa de un producto con variantes tiene que elegir una. Sin variante, el
        // pedido quedaba sobre el stock del producto padre (que con variantes es 0) y al aprobarse
        // descuadraba el stock. La cotización sí puede ir sin variante: si el mayorista no ve las
        // opciones, el admin se las asigna al aprobarla (ver approveCotizacion).
        const buyerType = isMayorista ? "MAYORISTA" : "MINORISTA";
        if (activeVariants.some((v) => v.visibility === "AMBOS" || v.visibility === buyerType)) {
          return res.status(400).json({
            error: `Elegí una opción de "${product.name}" (color, modelo, etc.) antes de comprar. Sacalo del carrito y volvé a agregarlo desde el producto.`,
          });
        }
      }

      // Validación de stock: en una compra directa con variante elegida, el de ESA variante. Antes se
      // miraba la suma de todas las variantes, así que se podía comprar más de lo que tenía la elegida.
      // La cotización sigue mirando la suma: al aprobarla el admin puede repartir la línea entre
      // variantes. Sin variante, como siempre: la suma de las variantes o product.stock.
      if (selectedVariant && method !== "COTIZACION") {
        if (!selectedVariant.stockUnlimited && selectedVariant.stock < qty) {
          return res.status(400).json({
            error: `Stock insuficiente para "${product.name}" (${variantLabel}). Disponible: ${selectedVariant.stock}`,
          });
        }
      } else if (productHasVariants) {
        const anyUnlimited = activeVariants.some((v) => v.stockUnlimited);
        if (!anyUnlimited) {
          const totalVariantStock = activeVariants.reduce((sum, v) => sum + v.stock, 0);
          if (totalVariantStock < qty) {
            return res.status(400).json({
              error: `Stock insuficiente para "${product.name}". Stock total disponible: ${totalVariantStock}`,
            });
          }
        }
      } else {
        if (!product.stockUnlimited && product.stock < qty) {
          return res.status(400).json({
            error: `Stock insuficiente para "${product.name}". Disponible: ${product.stock}`,
          });
        }
      }

      // Precio efectivo (variante > producto por grupo + descuentos por cantidad) calculado por el
      // helper compartido con el carrito. Antes el cálculo era manual acá y los tiers salían SIEMPRE
      // del producto → con variantes daba precios y % de descuento absurdos.
      // SEGURIDAD: el precio SIEMPRE se calcula server-side; jamás se acepta el precio del cliente.
      const finalPrice = effectiveUnitPrice({
        product, variant: selectedVariant, isMayorista, quantity: qty,
      });

      // COMENTADO: esta suma mezclaba pesos y dólares en una sola variable. Ya no se lee en ningún
      // lado (el mínimo del cupón y el mayorista miran totalArs, y el total final lo arma
      // computeOrderTotals más abajo), pero se deja el renglón a la vista para que quede claro
      // dónde estaba el problema de origen.
      // total += finalPrice * item.quantity;
      total += finalPrice * qty; // (sin uso: `total` se reasigna con totales.totalArs)

      // SKU de la variante seleccionada — reusa selectedVariant (traída arriba para el precio).
      // Antes se hacía una segunda consulta solo para el SKU:
      // let variantSku = null;
      // if (item.variantId) {
      //   const variant = await prisma.productVariant.findUnique({
      //     where: { id: parseInt(item.variantId) },
      //     select: { sku: true },
      //   });
      //   variantSku = variant?.sku || null;
      // }
      const variantSku = selectedVariant?.sku || null;

      // Moneda de este ítem — snapshot al momento de la venta, igual que price/cost.
      // Sale del PRODUCTO: la variante no tiene moneda propia (define el número, no la unidad).
      // Antes se le pasaban también variant/isMayorista/quantity, cuando la moneda podía venir de la
      // variante y había que averiguar de dónde salía el precio; ya no hace falta (ver pricing.js).
      const itemCurrency = effectiveCurrency({ product });

      orderItems.push({
        productId:    product.id,
        quantity:     qty,
        price:        finalPrice,
        currency:     itemCurrency,
        variantId:    selectedVariant ? parseInt(item.variantId) : null,
        variantLabel,
        variantSku,
      });
    }

    // Si el cliente es minorista y algún ítem del carrito está en USD, el pedido NO puede pagarse
    // por MercadoPago/Efectivo/Transferencia (no hay conversión automática en el sistema) — se
    // fuerza a A_CONVENIR para que el admin contacte al cliente y arregle el pago manualmente.
    // Recalculado SIEMPRE server-side (nunca se confía en el paymentMethod que mande el cliente),
    // igual que isMayorista.
    const hasUsdItem = orderItems.some((i) => i.currency === "USD");
    if (!isMayorista && hasUsdItem) {
      method = "A_CONVENIR";
    }

    // Validar compra mínima para clientes mayoristas.
    // El mínimo está configurado SOLO en pesos (no hay mínimo en dólares por ahora), así que:
    //  - Pedido 100% en pesos → se exige el mínimo como siempre.
    //  - Pedido con algún ítem en USD → NO se exige. No hay contra qué medir la parte en dólares
    //    (el sistema no convierte monedas) y exigir el mínimo solo sobre la parte en pesos dejaría
    //    afuera a un mayorista que gasta mucho, pero en dólares. Se lo deja comprar.
    // Cuando se agregue un mínimo en dólares, este es el lugar: compararlo contra totalUsd.
    // Antes `total` (suma cruda que mezcla monedas) se comparaba contra el mínimo, así que un ítem
    // de USD 300 hacía "alcanzar" un mínimo de $300.
    const totalArs = orderItems
      .filter((i) => i.currency !== "USD")
      .reduce((sum, i) => sum + i.price * i.quantity, 0);
    if (isMayorista && !hasUsdItem) {
      const configRows = await prisma.siteConfig.findMany({ where: { key: "mayoristaMinimoCompra" } });
      const minimo = parseFloat(configRows[0]?.value || "0");
      // Antes: if (minimo > 0 && total < minimo) {
      if (minimo > 0 && totalArs < minimo) {
        return res.status(400).json({
          error: `El pedido no llega al monto mínimo mayorista de ${new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS" }).format(minimo)}`,
        });
      }
    }

    // Aplicar cupón si se envió uno (ahora también válido para COTIZACION)
    let appliedCoupon = null;
    let couponDiscount = 0;
    if (couponCode) {
      const coupon = await prisma.coupon.findUnique({
        where: { code: couponCode.toUpperCase().trim() },
        include: { customer: { select: { email: true } } },
      });
      // Validar cupón (misma lógica que /validate, pero sin abortar la orden si falla)
      const now = new Date();
      const isValid =
        coupon &&
        coupon.active &&
        (!coupon.expiresAt || now <= new Date(coupon.expiresAt)) &&
        // Antes: (!coupon.minPurchase || total >= coupon.minPurchase)
        // Comentado: `total` mezclaba pesos y dólares, así que un ítem de USD 300 hacía "alcanzar"
        // una compra mínima de $300. El mínimo del cupón está en pesos → se mide contra los pesos,
        // igual que ya se hace con el mínimo de compra mayorista unas líneas más arriba.
        (!coupon.minPurchase || totalArs >= coupon.minPurchase) &&
        // Cupón personal: solo para esa cuenta, según el token. Antes se comparaba con el email que
        // escribía el comprador, así que cualquiera usaba el cupón de otro poniendo su email.
        // Antes: (!coupon.customerId || coupon.customer?.email.toLowerCase() === customerEmail.toLowerCase());
        (!coupon.customerId || coupon.customerId === registeredCustomer?.id);

      if (isValid) {
        // Verificar usos totales
        const totalUsages = coupon.maxUses
          ? await prisma.couponUsage.count({ where: { couponId: coupon.id } })
          : 0;
        const underTotalLimit = !coupon.maxUses || totalUsages < coupon.maxUses;

        // Verificar usos por cliente
        // Con sesión, los usos se cuentan con el email de la CUENTA. Antes con el que escribía el
        // comprador: cambiándolo, el mismo cliente usaba sin límite un cupón de "1 por cliente".
        // Antes: customerEmail: customerEmail.toLowerCase()
        const usageEmail = (registeredCustomer?.email || customerEmail).toLowerCase();
        const customerUsages = coupon.maxUsesPerCustomer
          ? await prisma.couponUsage.count({ where: { couponId: coupon.id, customerEmail: usageEmail } })
          : 0;
        const underCustomerLimit = !coupon.maxUsesPerCustomer || customerUsages < coupon.maxUsesPerCustomer;

        if (underTotalLimit && underCustomerLimit) {
          // COMENTADO: el descuento se calculaba sobre `total`, que sumaba pesos y dólares en un
          // mismo número. Un 10% sobre un pedido de $11.000 + USD 100 descontaba 1.110 de una
          // unidad que no existe, y después se guardaba como si fueran pesos.
          // couponDiscount = coupon.discountType === "PERCENTAGE"
          //   ? Math.round((total * coupon.discountValue) / 100 * 100) / 100
          //   : Math.min(coupon.discountValue, total);
          // total = Math.max(0, total - couponDiscount);
          //
          // Ahora el cálculo por moneda se hace todo junto más abajo, con computeOrderTotals().
          // Acá solo se marca que el cupón pasó todas las validaciones.
          appliedCoupon = coupon;
        }
      }
    }

    // Aplicar IVA si el cliente es mayorista y lo solicitó.
    // SEGURIDAD: solo se aplica si el cliente está registrado como MAYORISTA en la DB.
    // El flag wantsInvoice del body se ignora para minoristas.
    // El IVA se calcula por producto según su campo ivaRate (10.5% o 21%).
    const applyIva = isMayorista && wantsInvoice === true;

    // COMENTADO: el IVA se calculaba sobre el precio de lista y el cupón se restaba del total
    // DESPUÉS, así que el descuento se llevaba puesto también el IVA de la parte descontada.
    // Además sumaba el IVA de los ítems en dólares dentro del mismo número que el de pesos.
    // let ivaAmount = 0;
    // if (applyIva) {
    //   for (const item of orderItems) {
    //     const prod = await prisma.product.findUnique({
    //       where: { id: item.productId },
    //       select: { ivaRate: true },
    //     });
    //     const rate = (prod?.ivaRate ?? 21) / 100;
    //     ivaAmount += Math.round(item.price * item.quantity * rate * 100) / 100;
    //   }
    //   ivaAmount = Math.round(ivaAmount * 100) / 100;
    //   total = Math.round((total + ivaAmount) * 100) / 100;
    // }
    //
    // Ahora: una sola consulta para traer las alícuotas y computeOrderTotals() hace todo el cálculo
    // por moneda, en el orden correcto — (subtotal − cupón) + IVA sobre la base ya descontada.
    let ivaRates = null;
    if (applyIva) {
      const prods = await prisma.product.findMany({
        where: { id: { in: [...new Set(orderItems.map((i) => i.productId))] } },
        select: { id: true, ivaRate: true },
      });
      ivaRates = Object.fromEntries(prods.map((p) => [p.id, p.ivaRate ?? 21]));
    }

    // Envío: método, dirección y costo validados acá (ver services/shipping.service.js). shippingCost es
    // lo que el cliente vio en pantalla: solo sirve para avisarle si cambió, nunca se cobra ese número.
    const shipping = await resolveOrderShipping({
      shippingMethod, shippingAddress, expectedCost: shippingCost, isQuotation: method === "COTIZACION",
    });
    if (shipping.error) return res.status(shipping.status).json({ error: shipping.error });

    // Descuento por monto (ej. Black Friday): la promo vigente para este tipo de cliente que más
    // descuento da con este carrito. Como los precios, la decide SIEMPRE el servidor: el navegador solo
    // la muestra. null si no hay promo o el carrito no llega al primer escalón.
    // Antes: const promoAplicada = await promoForOrder({ ... }); — un error de lectura era "sin promo"
    const promoCheckout = await promoOr503(res, { customerType: isMayorista ? "MAYORISTA" : "MINORISTA", items: orderItems });
    if (promoCheckout.sent) return;
    const promoAplicada = promoCheckout.promo;

    const totales = computeOrderTotals({
      items:  orderItems,
      coupon: appliedCoupon,
      ivaRates,
      shippingCost: shipping.cost,
      promo:  promoAplicada?.rule || null,
    });

    // Nombres viejos mantenidos para no tocar el resto de la función: ahora son SOLO la parte
    // en pesos. La parte en dólares viaja en los campos *Usd.
    total                 = totales.totalArs;
    const ivaAmount       = totales.ivaAmountArs;
    couponDiscount        = totales.couponDiscountArs;

    // Crear la orden en la base de datos con el método de pago elegido.
    // Si el cliente está registrado, vincular la orden a su cuenta via customerId.
    const order = await prisma.order.create({
      data: {
        customerName,
        customerEmail,
        customerPhone: customerPhone || null,
        // La cuenta sale del token (ver registeredCustomer). Antes: customerId ? parseInt(customerId) : null
        customerId:    registeredCustomer ? registeredCustomer.id : null,
        total,
        // totalUsd: solo se guarda si el pedido REALMENTE tiene ítems en dólares. Si no, queda null
        // y el pedido se comporta igual que siempre (100% pesos).
        ...(totales.hasUsd ? { totalUsd: totales.totalUsd } : {}),
        // Pedidos MINORISTA con efectivo o transferencia pasan a QUOTE_APPROVED ("Aprobada sin pagar"):
        // el pedido está aceptado pero el pago aún no fue confirmado por el admin.
        // MercadoPago queda PENDING hasta que el webhook confirme el pago.
        // COTIZACION siempre sigue su flujo propio.
        status: (!isMayorista && ["EFECTIVO", "TRANSFERENCIA"].includes(method)) ? "QUOTE_APPROVED" : "PENDING",
        // fulfillmentStatus queda PENDIENTE hasta que el admin confirme el pago (APPROVED)
        fulfillmentStatus: "PENDIENTE",
        paymentMethod: method,
        // customerType se determina a partir del tipo de cliente registrado
        // isMayorista ya fue calculado arriba consultando la DB por el cliente del token
        customerType: isMayorista ? "MAYORISTA" : "MINORISTA",
        wantsInvoice: applyIva,
        ivaAmount,
        ...(totales.hasUsd ? { ivaAmountUsd: totales.ivaAmountUsd } : {}),
        customerNote: customerNote?.trim() || null,
        sessionId: trackingSessionId,
        ...(metaBrowserData ? { metaBrowser: metaBrowserData } : {}),
        // Antes: ["RETIRO", "ENVIO"].includes(shippingMethod) ? shippingMethod : "RETIRO"
        shippingMethod: shipping.method,
        shippingCost:   shipping.cost,
        ...(shipping.address ? { shippingAddress: shipping.address } : {}),
        ...(appliedCoupon ? {
          couponId: appliedCoupon.id,
          couponDiscount,
          // Los cupones de monto fijo dejan esto en 0 (el valor del cupón está en pesos).
          ...(totales.hasUsd ? { couponDiscountUsd: totales.couponDiscountUsd } : {}),
        } : {}),
        // Descuento por monto (ver promoAplicada arriba y Order.promoRule en el schema)
        ...(promoAplicada ? {
          promoId:       promoAplicada.id,
          promoRule:     promoAplicada.rule,
          promoPercent:  totales.promoPercent,
          promoDiscount: totales.promoDiscountArs,
        } : {}),
        items: {
          create: orderItems,
        },
      },
      include: {
        items: {
          include: {
            product: { select: { id: true, name: true, images: true } },
          },
        },
        // Incluir cupón para mostrarlo en el email de confirmación
        coupon: { select: { code: true } },
      },
    });

    // Registrar uso del cupón si se aplicó uno
    // COMENTADO: antes el uso del cupón se registraba acá, al CREAR la orden. Problema: en MercadoPago
    // la orden queda PENDING hasta que el webhook confirme el pago; si el pago se rechazaba o el cliente
    // abandonaba el checkout, el cupón quedaba "gastado" igual (sobre todo los de un solo uso).
    // Ahora el uso se registra recién cuando la orden pasa a APPROVED (pago confirmado), vía
    // recordCouponUsageOnApproval(), llamado desde updateOrderStatus y desde el webhook de MP.
    // El cupón aplicado sigue guardado en la orden (couponId/couponDiscount), solo se difiere el conteo.
    // if (appliedCoupon) {
    //   await prisma.couponUsage.create({
    //     data: {
    //       couponId: appliedCoupon.id,
    //       orderId: order.id,
    //       customerEmail: customerEmail.toLowerCase(),
    //     },
    //   });
    // }

    // COMENTADO: acá la cotización reservaba el stock de los productos sin variantes apenas se
    // creaba. Una cotización es un presupuesto, no una venta: mientras se negociaba (a veces días)
    // esa mercadería quedaba bloqueada para el resto de la tienda, y si el stock llegaba a cero el
    // producto se despublicaba solo del catálogo. Ahora el stock se descuenta cuando la orden pasa a
    // APPROVED (abonada), que es el mismo momento en que lo hace cualquier otro pedido.
    // if (method === "COTIZACION") {
    //   for (const item of orderItems) {
    //     if (itemHasVariants[item.productId]) continue;
    //     const product = await prisma.product.findUnique({ where: { id: item.productId } });
    //     if (!product || product.stockUnlimited) continue;
    //     const newStock = Math.max(0, product.stock - item.quantity);
    //     await prisma.product.update({
    //       where: { id: item.productId },
    //       data: { stock: newStock, ...(newStock === 0 ? { active: false } : {}) },
    //     });
    //   }
    // }
    // Sigue validándose el stock disponible más arriba: no se puede cotizar más de lo que hay.

    // Para cotizaciones: guardar clientSnapshot con los items iniciales.
    // El cliente siempre verá esta copia hasta que el admin presione "Actualizar cotización".
    if (method === "COTIZACION") {
      // Antes: el snapshot se armaba acá con un map propio. Ahora usa buildSnapshot, que es el mismo
      // criterio que el resto del circuito y contempla ítems libres y variantes.
      const snapshot = await buildSnapshot(order.id);
      await prisma.order.update({
        where: { id: order.id },
        // stockDeducted queda en false: la cotización no reserva nada. Se marca recién cuando la
        // orden pasa a APPROVED y updateOrderStatus descuenta de verdad.
        data:  { clientSnapshot: snapshot },
      });
      order.clientSnapshot = snapshot;
    }

    // Sacar del carrito lo que se acaba de pedir. Antes lo hacía solo el navegador del cliente
    // (Checkout → clearCart) y, si esa llamada fallaba, el carrito quedaba cargado aunque el pedido
    // existiera (pasó con una cotización mayorista). Con MercadoPago se espera a que el pago se
    // apruebe (webhook / getOrderPaymentStatus): si lo rechazan, el cliente conserva su carrito.
    if (method !== "MERCADOPAGO") {
      await removeOrderedItemsFromCart(prisma, order.id);
    }

    // Avanzar la secuencia del ID de forma aleatoria entre 3 y 8 posiciones.
    // Esto hace que el siguiente pedido no sea consecutivo (ej: #31 → #35, no #32).
    // Se suma entre 2 y 7 porque Prisma ya consumió 1 incremento al crear la orden.
    const randomJump = Math.floor(Math.random() * 6) + 2; // 2-7 extra → salto total 3-8
    await prisma.$executeRawUnsafe(
      `SELECT setval(pg_get_serial_sequence('"orders"', 'id'), currval(pg_get_serial_sequence('"orders"', 'id')) + ${randomJump})`
    );

    // Enviar emails según el método de pago:
    // - MERCADOPAGO: los emails se manejan via webhook cuando el pago se confirma
    // - EFECTIVO / TRANSFERENCIA: confirmar al cliente y notificar al admin
    // - COTIZACION: enviar cotización al cliente y notificar al admin
    // - A_CONVENIR: rama PROPIA — NO sumar a la de EFECTIVO/TRANSFERENCIA, esos templates
    //   asumen uno de esos dos métodos y mostrarían mal la etiqueta y datos bancarios de más.
    if (method === "EFECTIVO" || method === "TRANSFERENCIA") {
      sendOrderConfirmationToCustomer(order).catch(() => {}); // fire-and-forget
      sendOrderNotificationToAdmin(order).catch(() => {});
    } else if (method === "COTIZACION") {
      sendCotizacionToCustomer(order).catch(() => {}); // fire-and-forget
      sendCotizacionToAdmin(order).catch(() => {});
    } else if (method === "A_CONVENIR") {
      sendACConvenirToCustomer(order).catch(() => {}); // fire-and-forget
      sendACConvenirToAdmin(order).catch(() => {});
    }
    // WhatsApp a la tienda (25/11/2026): "pedido nuevo". Mercado Pago avisa cuando se acredita el pago
    // (payment.controller.js), igual que el email. Nunca tira error ni frena el pedido.
    if (method !== "MERCADOPAGO") notifyNewOrderWhatsapp(order);

    // Sin `cost` en las líneas. Va sobre una copia porque los emails de arriba siguen leyendo `order`
    // en segundo plano. No se consulta quién pide: el producto de estas líneas solo trae id, nombre
    // y fotos, y una consulta que fallara acá daría error con el pedido YA creado (el cliente
    // podría repetirlo).
    res.status(201).json(sanitizeOrdersForCustomer({ ...order }));
  } catch (err) {
    console.error("createOrder error:", err);
    res.status(500).json({ error: "Error al crear la orden" });
  }
}

// PATCH /api/orders/:id/status - Actualizar estado de la orden (admin)
async function updateOrderStatus(req, res) {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const validStatuses = ["PENDING", "QUOTE_APPROVED", "PAYMENT_REVIEW", "APPROVED", "REJECTED", "CANCELLED"];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: "Estado inválido" });
    }

    // Obtener el estado actual antes de actualizar
    const existing = await prisma.order.findUnique({
      where: { id: parseInt(id) },
      include: { items: true },
    });
    if (!existing) return res.status(404).json({ error: "Orden no encontrada" });

    // Devolver stock al cancelar o rechazar, si esta orden efectivamente lo tenía descontado.
    // Antes la condición era "es una COTIZACION y todavía no estaba resuelta", y eso fallaba en dos
    // casos: una cotización ya pagada (confirmCotizacionPayment le cambia el paymentMethod, así que
    // dejaba de contar como cotización) y una venta manual, que descuenta al registrarse. Con
    // stockDeducted como fuente de verdad los dos quedan cubiertos y no hay forma de devolver stock
    // que nunca se descontó.
    const wasCotizacion   = existing.paymentMethod === "COTIZACION";
    let willReturnStock = (status === "CANCELLED" || status === "REJECTED") && existing.stockDeducted;
    // yaDescontado: esta orden ya tiene su stock descontado por otro camino — una venta manual
    // (descuenta al registrarse) o una cotización vieja, anterior a que dejaran de reservar stock.
    const yaDescontado    = existing.stockDeducted;
    let willDeductStock = status === "APPROVED" && existing.status !== "APPROVED" && !yaDescontado;

    // Reclamar el movimiento de stock en UNA operación de la base, como claimApproval con los pagos de
    // Mercado Pago. Antes la decisión salía solo de la lectura de arriba: dos clics seguidos en
    // "Abonado" (o dos pestañas) leían los dos "sin descontar" y el stock se descontaba dos veces; lo
    // mismo al cancelar, que lo devolvía dos veces. Ahora stockDeducted se da vuelta con una condición,
    // y solo el pedido que lo da vuelta mueve el stock.
    // Se descuenta: queda marcado para que no se descuente dos veces y para que, si después se
    // cancela, se sepa que ese stock hay que devolverlo. Se devuelve: vuelve a no tener nada descontado.
    //
    // El reclamo, el estado nuevo y todos los movimientos de stock van en UNA transacción: si algo falla
    // a mitad de camino no queda la marca dada vuelta con el stock movido a medias (y un segundo clic que
    // ya no arregla nada). Las líneas se mueven siempre en el mismo orden y la publicación se decide al
    // final (ver "Orden de los candados" en services/stock.service.js).
    const updateData = { status };
    // Al abonar, pasar automáticamente a "En preparación" si estaba en Pendiente
    if (status === "APPROVED" && existing.fulfillmentStatus === "PENDIENTE") {
      updateData.fulfillmentStatus = "EN_PREPARACION";
    }
    // Antes: if (willReturnStock) updateData.stockDeducted = false; / if (willDeductStock) ... = true;
    // (ahora lo hace el reclamo)

    // Datos comunes de los movimientos de stock de este cambio de estado (historial)
    const stockRef   = { type: "order", id: existing.id };
    const stockActor = actorOf(req.user);

    const { order, deducted } = await stockService.transaction(async (tx) => {
      if (willDeductStock) {
        const { count } = await tx.order.updateMany({ where: { id: existing.id, stockDeducted: false }, data: { stockDeducted: true } });
        willDeductStock = count === 1;
      }
      if (willReturnStock) {
        const { count } = await tx.order.updateMany({ where: { id: existing.id, stockDeducted: true }, data: { stockDeducted: false } });
        willReturnStock = count === 1;
      }

      const order = await tx.order.update({ where: { id: existing.id }, data: updateData });

      // Uso del cupón: en la misma transacción que la aprobación (ver recordCouponUsageOnApproval)
      if (status === "APPROVED" && existing.status !== "APPROVED") {
        await recordCouponUsageOnApproval(existing.id, tx);
      }

      const touched  = new Set(); // productos a publicar o despublicar al final
      const deducted = [];        // productos sin variantes descontados: para el reparto entre otros pedidos

      if (willReturnStock) {
        // Recargar items frescos para capturar variantIds asignados en approveCotizacion
        const freshItems = await tx.orderItem.findMany({ where: { orderId: existing.id } });
        const note = status === "REJECTED" ? "Pedido rechazado" : null;
        for (const item of sortUnits(freshItems)) {
          // Ítem libre o de un producto borrado (productId null): no hay stock que devolver. Antes la
          // consulta con id null tiraba error a mitad del recorrido, con el estado nuevo ya guardado:
          // el pedido quedaba cancelado con parte del stock sin devolver.
          if (!item.productId) continue;
          if (item.variantId) {
            // Variante asignada en confirmación → devolver stock a la variante (y republicar el producto
            // si estaba oculto por falta de stock, como antes)
            const r = await adjustStock({ variantId: item.variantId, delta: item.quantity, reason: REASONS.CANCELACION, ref: stockRef, actor: stockActor, note, tx, visibility: "none" });
            if (r.ok) touched.add(r.productId);
            continue;
          }
          // Sin variantId: verificar si el producto tiene variantes
          const variantCount = await tx.productVariant.count({ where: { productId: item.productId, active: true } });
          if (variantCount > 0) continue; // variante sin asignar — nunca se reservó stock
          // Producto sin variantes: devolver. Se republica solo si no lo ocultó el admin a mano (B12):
          // lo decide syncProductVisibility al final. Antes: stock + qty y active: true acá.
          const r = await adjustStock({ productId: item.productId, delta: item.quantity, reason: REASONS.CANCELACION, ref: stockRef, actor: stockActor, note, tx, visibility: "none" });
          if (r.ok) touched.add(item.productId);
        }
      }

      // Descontar stock solo si pasa a APPROVED y antes NO estaba APPROVED.
      // Antes se excluía a las cotizaciones porque descontaban al crearse; ya no lo hacen, así que
      // este es el único lugar donde una cotización descuenta stock: cuando se marca abonada.
      // stockDeducted sigue frenando el doble descuento de lo que sí descontó por otro camino: las
      // ventas manuales (descuentan al registrarse) y las cotizaciones viejas, anteriores a este
      // cambio, que todavía tienen su stock reservado.
      // Las líneas se leen acá adentro (después del reclamo), no las del principio del pedido.
      if (willDeductStock) {
        const lines = await tx.orderItem.findMany({ where: { orderId: existing.id } });
        for (const item of sortUnits(lines)) {
          // Ítem libre o de un producto borrado: no hay stock que descontar (ver el recorrido de arriba).
          // Antes la consulta con id null cortaba la aprobación a la mitad: sin stock, cupón ni email.
          if (!item.productId) continue;
          // Si el item tiene variante, descontar stock de la variante; si no, del producto base.
          if (item.variantId) {
            const r = await adjustStock({ variantId: item.variantId, delta: -item.quantity, reason: REASONS.VENTA, ref: stockRef, actor: stockActor, tx, visibility: "none" });
            if (r.ok) touched.add(r.productId);
            continue;
          }

          // Línea sin variante de un producto CON variantes (surtido repartido al aprobar la cotización,
          // o variante nunca asignada): su stock vive en las variantes, no en el producto, que en estos
          // casos tiene stock 0. Antes se descontaba de ese 0 y el "ajuste de otras órdenes" de abajo
          // corría con 0 disponible: le sacaba el producto a los pedidos pendientes de OTROS clientes y
          // los cancelaba con "se agotó el stock". Ahora no se toca nada, mismo criterio que la
          // devolución de stock de arriba ("variante sin asignar — nunca se reservó stock").
          // Desde el 30/10/2026 approveCotizacion parte el surtido en una línea por variante, así que
          // esto queda para las cotizaciones aprobadas antes de ese cambio y las variantes nunca asignadas.
          const variantCount = await tx.productVariant.count({ where: { productId: item.productId, active: true } });
          if (variantCount > 0) continue;

          const product = await tx.product.findUnique({ where: { id: item.productId } });
          // ∞ de siempre: no hay nada que descontar. "Se consigue del proveedor" (10/12/2026): se descuenta lo del
          // depósito, pero no se reparte entre otros pedidos (se sigue vendiendo aunque el depósito llegue a 0).
          // Antes: if (!product || product.stockUnlimited) continue;
          if (!product || isPlainUnlimited(product)) continue;
          if (isCounted(product)) {
            const r = await adjustStock({ productId: item.productId, delta: -item.quantity, reason: REASONS.VENTA, ref: stockRef, actor: stockActor, tx, visibility: "none" });
            if (r.ok) touched.add(item.productId);
            continue;
          }

          // Descontar (nunca baja de 0; si llega a 0 se despublica al final). newStock es el número que
          // quedó, leído con la fila bloqueada: con él se reparte lo que queda entre los otros pedidos.
          // Antes: newStock = Math.max(0, product.stock - qty) con el product leído antes, y si en el
          // medio entraba otra venta se pisaba.
          const moved = await adjustStock({ productId: item.productId, delta: -item.quantity, reason: REASONS.VENTA, ref: stockRef, actor: stockActor, tx, visibility: "none" });
          if (!moved.ok) continue;
          touched.add(item.productId);
          deducted.push({ productId: item.productId, productName: product.name, newStock: moved.after });
        }
      }

      for (const pid of [...touched].sort((a, b) => a - b)) {
        await syncProductVisibility(pid, tx);
      }
      return { order, deducted };
    });

    // Ajustar otras órdenes PENDING/QUOTE_APPROVED que tengan los productos que se acaban de descontar
    // (con el descuento ya confirmado). Antes se hacía línea por línea en medio del descuento; el
    // resultado es el mismo: cada producto se reparte con el número que le quedó.
    // Se excluyen las COTIZACIONES porque su stock ya está reservado por separado.
    // Se ordenan por ID ascendente (más antiguas primero) para respetar el orden de llegada.
    for (const { productId, productName: deductedName, newStock } of deducted) {
      const affectedItems = await prisma.orderItem.findMany({
        where: {
          productId,
          order: {
            id:            { not: existing.id },
            status:        { in: ["PENDING", "QUOTE_APPROVED"] },
            paymentMethod: { not: "COTIZACION" }, // cotizaciones tienen su propio stock reservado
          },
        },
        orderBy: { orderId: "asc" },
      });

      // Distribuir el stock restante entre las órdenes afectadas (first-come, first-served)
      let stockLeft = newStock;
      for (const affected of affectedItems) {
        if (affected.quantity <= stockLeft) {
          // Esta orden puede quedarse con su cantidad completa
          stockLeft -= affected.quantity;
          continue;
        }

        if (stockLeft > 0) {
          // Reducir cantidad al stock disponible
          await prisma.orderItem.update({
            where: { id: affected.id },
            data:  { quantity: stockLeft },
          });
          stockLeft = 0;
        } else {
          // Sin stock: eliminar el item de la orden
          await prisma.orderItem.delete({ where: { id: affected.id } });
        }

        // Recalcular el total y actualizar clientSnapshot con los items actuales en BD
        // (el snapshot es lo que el cliente ve — debe reflejar que su item fue reducido/eliminado)
        // Antes: const remainingItems = await prisma.orderItem.findMany(...) y de ahí salían el
        // total y el snapshot. Ahora los arman recalcOrderTotals y buildSnapshot, que leen los
        // mismos ítems, así que esa consulta quedó al pedo.
        // Antes: const newTotal = remainingItems.reduce((sum, i) => sum + i.price * i.quantity, 0);
        // Comentado: mismo problema que los demás recálculos (monedas mezcladas, cupón e IVA
        // descartados). Acá importa especialmente: si a una cotización con descuento se le agota
        // un producto, el ajuste automático le devolvía el precio de lista al cliente.
        const totalsData  = await recalcOrderTotals(affected.orderId);
        // Antes este snapshot se armaba a mano acá y se quedaba corto: sin listPrice (el cliente
        // perdía el descuento por producto), sin currency, sin el nombre de los ítems libres y sin
        // la variante. buildSnapshot es el mismo que usa el resto del circuito.
        const newSnapshot = await buildSnapshot(affected.orderId);

        // Notificar al cliente que su cotización fue ajustada por falta de stock
        const productName = deductedName || "un producto";
        const stockMsg = stockLeft > 0
          ? `La cantidad de "${productName}" fue reducida a ${stockLeft} por falta de stock.`
          : `"${productName}" fue eliminado de tu cotización porque se agotó el stock.`;

        // Si no quedan items, cancelar la orden automáticamente
        const autoCancel = newSnapshot.length === 0;
        await prisma.order.update({
          where: { id: affected.orderId },
          data:  {
            ...totalsData,
            clientSnapshot: newSnapshot,
            adminNotes:     stockMsg,
            ...(autoCancel ? { status: "CANCELLED", cancelReason: "Cancelada automáticamente: productos sin stock disponible." } : {}),
          },
        });
      }
    }

    // Registrar el uso del cupón ahora que la orden está aprobada (pago confirmado).
    // Antes se registraba al crear la orden y un pago fallido igual lo consumía. Idempotente.
    if (status === "APPROVED" && existing.status !== "APPROVED") {
      // Antes: await recordCouponUsageOnApproval(existing.id); — ahora va dentro de la transacción de arriba
      // Si el admin aprueba a mano (ej. un pago de MercadoPago cuyo aviso no llegó), lo comprado
      // también sale del carrito del cliente. Ver utils/cartCleanup.js.
      await removeOrderedItemsFromCart(prisma, existing.id);
      // Meta: aviso de compra a la API de conversiones (si está configurada). No bloquea la respuesta
      // y nunca tira; el servicio decide si corresponde (pedido web, tipo de cliente).
      sendPurchaseEvent(existing.id).catch(() => {});
    }

    // Al aprobar un pedido de un cliente MAYORISTA, resetear su contador de restock
    // para que el cron no le envíe recordatorios hasta que vuelvan a pasar 20 días sin comprar.
    if (status === "APPROVED" && existing.status !== "APPROVED" && existing.customerId) {
      const cust = await prisma.customer.findUnique({ where: { id: existing.customerId } });
      if (cust?.type === "MAYORISTA") {
        await prisma.customer.update({
          where: { id: existing.customerId },
          data: { restockEmailCount: 0, restockEmailSentAt: null },
        });
      }
    }

    // Limpieza global: cancela cualquier orden QUOTE_APPROVED/PENDING sin items,
    // incluyendo datos que quedaron en ese estado antes de este fix.
    // Corre en cada cambio de estado para cubrir casos históricos.
    const allEmptyOrders = await prisma.order.findMany({
      where: {
        id:     { not: existing.id },
        status: { in: ["PENDING", "QUOTE_APPROVED"] },
        items:  { none: {} },
      },
    });
    for (const emptyOrder of allEmptyOrders) {
      await prisma.order.update({
        where: { id: emptyOrder.id },
        data:  {
          status:       "CANCELLED",
          cancelReason: "Cancelada automáticamente: productos sin stock disponible.",
          adminNotes:   emptyOrder.adminNotes || "Esta cotización fue cancelada porque los productos se agotaron.",
        },
      });
    }

    // Notificar al cliente si el estado de pago cambió a APPROVED, REJECTED o CANCELLED.
    // El email se envía de forma no bloqueante para no retrasar la respuesta al admin.
    sendOrderPaymentStatusEmail({ ...existing, ...order }, status).catch((e) =>
      console.error("[EMAIL] sendOrderPaymentStatusEmail falló:", e.message)
    );
    // WhatsApp al cliente (25/11/2026): solo "pago aprobado" (ver customerStatusText). Solo si cambió.
    if (existing?.status !== status) notifyOrderStatusWhatsapp({ ...existing, ...order }, { kind: "payment", status });

    res.json(order);
  } catch (err) {
    console.error("updateOrderStatus error:", err);
    res.status(500).json({ error: "Error al actualizar el estado" });
  }
}

// Costo maestro del producto, pero SOLO si está cargado en la moneda que se está sumando.
// El costo de un producto vive en la moneda del producto (Product.currency), y esa moneda no tiene
// por qué coincidir con la de la línea vendida: una variante puede tener moneda propia distinta a la
// del padre. Cuando no coinciden devolvemos 0 en vez de mezclar pesos con dólares en el mismo total
// (el sistema no convierte monedas en ningún punto). El costo real de esas líneas se registra
// guardando el snapshot OrderItem.cost, que siempre gana sobre este fallback.
function costoMaestroEnMoneda(product, expectedCurrency) {
  if (!product) return 0;
  if ((product.currency || "ARS") !== expectedCurrency) return 0;
  return product.cost ?? 0;
}

// Costo propio de las variantes de las líneas que no tienen costo guardado: variantId -> cost (null =
// usa el del producto). Una sola consulta. Lo usan las ganancias del Dashboard y de Métricas: antes
// caían directo al costo del producto padre, mientras el detalle del pedido y la orden de compra usaban
// el de la variante, y una variante más cara que el padre mostraba más ganancia que la real (01/12/2026).
async function costosDeVariantes(items) {
  const ids = [...new Set(items.filter((i) => i.cost == null && i.variantId).map((i) => i.variantId))];
  if (ids.length === 0) return new Map();
  const variants = await prisma.productVariant.findMany({ where: { id: { in: ids } }, select: { id: true, cost: true } });
  return new Map(variants.map((v) => [v.id, v.cost]));
}

// Como costoMaestroEnMoneda, pero con el costo de la variante primero. La variante no tiene moneda
// propia: su costo está en la moneda del producto, así que vale el mismo control de moneda.
function costoCatalogoEnMoneda(item, expectedCurrency, variantCosts) {
  if (!item.product) return 0;
  if ((item.product.currency || "ARS") !== expectedCurrency) return 0;
  return (item.variantId ? variantCosts.get(item.variantId) : null) ?? item.product.cost ?? 0;
}

// GET /api/orders/stats - Estadísticas para el dashboard (admin)
// Soporta filtro por fecha: ?dateFrom=YYYY-MM-DD&dateTo=YYYY-MM-DD
async function getStats(req, res) {
  try {
    const { dateFrom, dateTo } = req.query;
    // Construir filtro de fecha si se pasan los parámetros
    const dateFilter = {};
    // Días en hora argentina, igual que Analíticas (ver utils/arDates.js).
    // Antes: new Date(dateFrom) y new Date(dateTo) con setHours(23, 59, 59, 999).
    if (isDay(dateFrom)) dateFilter.gte = arDayStart(dateFrom);
    if (isDay(dateTo))   dateFilter.lte = arDayEnd(dateTo);
    const orderDateWhere = Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {};

    // Los pedidos que incluyen algún ítem en USD quedan FUERA de las cifras en pesos: Order.total es
    // una suma cruda de los ítems sin distinguir moneda, así que un ítem de USD 25 le sumaría "25" al
    // total como si fueran pesos. Esos pedidos se contabilizan aparte en getStatsUsd (cuadro en dólares).
    // Los pedidos 100% en pesos —o sea todos los que existían antes de esta función— no cambian en nada.
    const noUsdItems = { items: { none: { currency: "USD" } } };
    // Contracara de noUsdItems: pedidos que SÍ mezclan monedas. Sus líneas en pesos son plata real
    // facturada en pesos y antes desaparecían de los dos cuadros del dashboard (acá quedaban afuera
    // por tener un ítem USD, y en getStatsUsd no entran porque ahí solo se suman las líneas en USD).
    const hasUsdItems = { items: { some: { currency: "USD" } } };

    const [totalOrders, approvedOrders, pendingOrders, totalRevenue, totalProducts, approvedItems, mixedArsItems, mixedNewRevenue] =
      await Promise.all([
        prisma.order.count({ where: { ...orderDateWhere } }),
        prisma.order.count({ where: { status: "APPROVED", ...orderDateWhere } }),
        prisma.order.count({ where: { status: "PENDING", ...orderDateWhere } }),
        prisma.order.aggregate({
          where: { status: "APPROVED", ...orderDateWhere, ...noUsdItems },
          // ivaAmount: se suma para poder DESCONTARLO de la ganancia más abajo. El IVA es plata que
          // se le cobra al cliente para girarla a ARCA, no es ingreso propio.
          // shippingCost: lo mismo, es para el correo o la moto.
          _sum: { total: true, ivaAmount: true, shippingCost: true },
        }),
        prisma.product.count({ where: { active: true } }),
        // Traer todos los items de órdenes APPROVED con el costo del producto
        // para calcular ganancia bruta = ingresos - costo
        // COMENTADO: filtraba por PEDIDO (noUsdItems), así que un pedido mixto perdía también el
        // costo de sus líneas en pesos. Ahora se filtra por MONEDA DE LA LÍNEA: entran todas las
        // líneas en pesos, vengan de un pedido 100% en pesos o de uno mixto. Para los pedidos que ya
        // existían (todos ARS) el conjunto es exactamente el mismo, así que los números no cambian.
        // prisma.orderItem.findMany({
        //   where: { order: { status: "APPROVED", ...orderDateWhere, ...noUsdItems } },
        //   include: { product: { select: { cost: true } } },
        // }),
        prisma.orderItem.findMany({
          where: { currency: "ARS", order: { status: "APPROVED", ...orderDateWhere } },
          // product.currency: para no sumar un costo maestro cargado en dólares a un total en pesos
          include: { product: { select: { cost: true, currency: true } } },
        }),
        // Líneas en PESOS de los pedidos mixtos VIEJOS, para recuperar su facturación (ver abajo).
        // Antes: where: { currency: "ARS", order: { ...hasUsdItems } } — sin el filtro totalUsd.
        // Ahora se limita a los pedidos mixtos ANTERIORES al cambio de monedas separadas
        // (totalUsd == null). En los nuevos, Order.total ya guarda solo los pesos y se suma directo
        // en la consulta de acá abajo, sin tener que reconstruirlo desde las líneas.
        prisma.orderItem.findMany({
          where: {
            currency: "ARS",
            order: { status: "APPROVED", ...orderDateWhere, ...hasUsdItems, totalUsd: null },
          },
          select: { price: true, quantity: true },
        }),
        // Pedidos mixtos NUEVOS: su Order.total ya es la parte en pesos, neta de cupón y con IVA.
        prisma.order.aggregate({
          where: { status: "APPROVED", ...orderDateWhere, ...hasUsdItems, totalUsd: { not: null } },
          _sum: { total: true, ivaAmount: true, shippingCost: true },
        }),
      ]);

    // Facturación en pesos = total de los pedidos 100% en pesos (Order.total, que ya trae cupón e IVA
    // aplicados) + las líneas en pesos de los pedidos mixtos. Para esas líneas se suma precio × cantidad
    // en crudo: el cupón y el IVA de un pedido mixto están calculados sobre un total que mezcla monedas,
    // así que prorratearlos daría un número inventado. Es una aproximación conservadora, pero muy
    // preferible a que esa plata no aparezca en ningún lado.
    const mixedArsRevenue = mixedArsItems.reduce((sum, i) => sum + i.price * i.quantity, 0);
    // Antes: const revenue = (totalRevenue._sum.total || 0) + mixedArsRevenue;
    // Ahora se suma también la facturación en pesos de los pedidos mixtos NUEVOS, que ya la tienen
    // bien guardada en Order.total (los viejos siguen reconstruyéndose desde las líneas).
    const revenue = (totalRevenue._sum.total || 0) + mixedArsRevenue + (mixedNewRevenue._sum.total || 0);
    // Costo total = suma de (cantidad × costo unitario) por cada item
    const variantCosts = await costosDeVariantes(approvedItems);
    const totalCost = approvedItems.reduce((sum, item) => {
      // Antes: solo item.product?.cost (costo MAESTRO), ignorando el costo guardado en la orden.
      // return sum + item.quantity * (item.product?.cost || 0);
      // Ahora: usa item.cost (snapshot del costo de ESE pedido) y solo cae al del producto si es null.
      // Se usa ?? (no ||) para respetar un costo guardado de 0.
      // COMENTADO: el fallback al costo maestro no miraba la moneda del producto. Un producto cargado
      // en USD con una variante en pesos deja líneas ARS cuyo costo maestro está en dólares → ese
      // número se sumaba tal cual a un total en pesos.
      // const unitCost = item.cost ?? item.product?.cost ?? 0;
      // Antes: item.cost ?? costoMaestroEnMoneda(item.product, "ARS") — ignoraba el costo de la variante
      const unitCost = item.cost ?? costoCatalogoEnMoneda(item, "ARS", variantCosts);
      return sum + item.quantity * unitCost;
    }, 0);
    // IVA facturado en pesos. NO es ingreso de la tienda: se le cobra al cliente y se le gira a
    // ARCA. Por eso se descuenta de la ganancia (la facturación sí lo sigue incluyendo, que es lo
    // que uno factura de verdad).
    // Los pedidos mixtos VIEJOS no aportan IVA acá a propósito: su ivaAmount está calculado sobre un
    // total que mezclaba monedas, así que prorratearlo daría un número inventado — y su facturación
    // ya se reconstruye desde las líneas, que vienen sin IVA.
    const ivaFacturado = (totalRevenue._sum.ivaAmount || 0) + (mixedNewRevenue._sum.ivaAmount || 0);

    // El envío que se le cobra al cliente tampoco es ganancia: se le paga al correo o a la moto.
    const envioCobrado = (totalRevenue._sum.shippingCost || 0) + (mixedNewRevenue._sum.shippingCost || 0);

    // Antes: const totalProfit = revenue - totalCost;
    // Comentado: contaba el IVA como ganancia. Un pedido de $100.000 + 21% mostraba $21.000 de
    // ganancia extra que en realidad hay que depositarle a ARCA.
    const totalProfit = revenue - ivaFacturado - envioCobrado - totalCost;

    res.json({
      totalOrders,
      approvedOrders,
      pendingOrders,
      totalRevenue: revenue,
      totalCost,
      totalProfit,
      // totalIva: lo consume el dashboard para poder aclarar de dónde sale la diferencia entre
      // facturación y ganancia.
      totalIva: Math.round(ivaFacturado * 100) / 100,
      totalShipping: Math.round(envioCobrado * 100) / 100,
      totalProducts,
    });
  } catch (err) {
    console.error("getStats error:", err);
    res.status(500).json({ error: "Error al obtener estadísticas" });
  }
}

// GET /api/orders/stats-usd - Estadísticas SOLO de lo vendido en dólares (admin)
// Mismo shape de respuesta que getStats para poder reusar el mismo render en el dashboard.
// A diferencia de getStats (que suma Order.total), acá la suma es a nivel de ÍTEM y filtrada por
// currency = USD: un pedido puede mezclar ítems en pesos y en dólares, y solo las líneas en dólares
// entran acá. Sin conversión: estos montos NUNCA se mezclan con los del cuadro en pesos.
async function getStatsUsd(req, res) {
  try {
    const { dateFrom, dateTo } = req.query;
    const dateFilter = {};
    // Días en hora argentina, igual que Analíticas (ver utils/arDates.js).
    // Antes: new Date(dateFrom) y new Date(dateTo) con setHours(23, 59, 59, 999).
    if (isDay(dateFrom)) dateFilter.gte = arDayStart(dateFrom);
    if (isDay(dateTo))   dateFilter.lte = arDayEnd(dateTo);
    const orderDateWhere = Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {};

    const usdItems = await prisma.orderItem.findMany({
      where: { currency: "USD", order: { status: "APPROVED", ...orderDateWhere } },
      // product.currency: hace falta para no contar un costo cargado en pesos como si fuera en dólares
      include: { product: { select: { cost: true, currency: true } } },
    });

    // Descuentos de cupón aplicados sobre la parte EN DÓLARES de los pedidos del período.
    // Antes no se restaban: la facturación en dólares se calculaba a precio de lista, así que un
    // cupón de porcentaje sobre un pedido con ítems en USD inflaba el cuadro en dólares.
    // (Los cupones de monto fijo dejan couponDiscountUsd en 0 — su valor está en pesos.)
    const usdCoupons = await prisma.order.aggregate({
      where: { status: "APPROVED", ...orderDateWhere, couponDiscountUsd: { not: null } },
      _sum: { couponDiscountUsd: true },
    });

    // Antes: const totalRevenue = usdItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const bruto = usdItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
    // El IVA en dólares NO se suma acá a propósito: la facturación en dólares se mide por las líneas
    // vendidas, y el IVA nunca fue ganancia (mismo criterio que el cuadro en pesos).
    const totalRevenue = Math.round(Math.max(0, bruto - (usdCoupons._sum.couponDiscountUsd || 0)) * 100) / 100;
    // Mismo criterio de costo que getStats: el snapshot del ítem manda, y solo cae al costo maestro
    // del producto si el ítem no lo tiene. ?? (no ||) para respetar un costo de 0.
    // COMENTADO: el fallback tomaba el costo del producto sin mirar su moneda. Una variante en USD
    // bajo un producto cargado en ARS deja líneas en dólares cuyo costo maestro está en pesos → se
    // sumaban esos pesos al costo en dólares e inflaban la ganancia del cuadro USD.
    // const totalCost = usdItems.reduce((sum, item) => {
    //   const unitCost = item.cost ?? item.product?.cost ?? 0;
    //   return sum + item.quantity * unitCost;
    // }, 0);
    const variantCosts = await costosDeVariantes(usdItems);
    const totalCost = usdItems.reduce((sum, item) => {
      // Antes: item.cost ?? costoMaestroEnMoneda(item.product, "USD") — ignoraba el costo de la variante
      const unitCost = item.cost ?? costoCatalogoEnMoneda(item, "USD", variantCosts);
      return sum + item.quantity * unitCost;
    }, 0);

    res.json({
      totalRevenue,
      totalCost,
      totalProfit: totalRevenue - totalCost,
    });
  } catch (err) {
    console.error("getStatsUsd error:", err);
    res.status(500).json({ error: "Error al obtener estadísticas en dólares" });
  }
}

// DELETE /api/orders/:id - Eliminar una orden (admin)
// 30/11/2026: si el pedido ya había descontado stock (pagado, o una venta manual, que descuenta al cargarse),
// al eliminarlo las unidades vuelven, igual que al cancelarlo. Antes se borraba y el stock quedaba descontado
// para siempre: la clienta lo vio probando con una venta manual de una calculadora (había 6, quedaron 5).
// Antes: findUnique + prisma.order.delete, sin mirar el stock.
async function deleteOrder(req, res) {
  try {
    const { id } = req.params;

    const order = await prisma.order.findUnique({ where: { id: parseInt(id) } });
    if (!order) {
      return res.status(404).json({ error: "Orden no encontrada" });
    }

    const stockRef   = { type: "order", id: order.id };
    const stockActor = actorOf(req.user);
    let returned = 0;
    await stockService.transaction(async (tx) => {
      // Reclamo atómico (como al cancelar): si se toca "Eliminar" dos veces, el stock vuelve una sola vez
      const { count } = await tx.order.updateMany({ where: { id: order.id, stockDeducted: true }, data: { stockDeducted: false } });
      if (count === 1) {
        const touched = new Set();
        const items = await tx.orderItem.findMany({ where: { orderId: order.id } });
        // Mismo recorrido que la devolución al cancelar (updateOrderStatus)
        for (const item of sortUnits(items)) {
          if (!item.productId) continue; // ítem libre o producto borrado: no hay stock que devolver
          if (item.variantId) {
            const r = await adjustStock({ variantId: item.variantId, delta: item.quantity, reason: REASONS.CANCELACION, ref: stockRef, actor: stockActor, note: "Pedido eliminado", tx, visibility: "none" });
            if (r.ok) { touched.add(r.productId); returned += item.quantity; }
            continue;
          }
          const variantCount = await tx.productVariant.count({ where: { productId: item.productId, active: true } });
          if (variantCount > 0) continue; // variante sin asignar: nunca se descontó
          const r = await adjustStock({ productId: item.productId, delta: item.quantity, reason: REASONS.CANCELACION, ref: stockRef, actor: stockActor, note: "Pedido eliminado", tx, visibility: "none" });
          if (r.ok) { touched.add(item.productId); returned += item.quantity; }
        }
        // Lo que vuelve a tener stock se publica de nuevo (salvo lo que el admin ocultó a mano)
        for (const pid of [...touched].sort((a, b) => a - b)) {
          await syncProductVisibility(pid, tx);
        }
      }
      // Prisma borra los OrderItems en cascada gracias a onDelete: Cascade en el schema
      await tx.order.delete({ where: { id: order.id } });
    });

    res.json({ message: "Orden eliminada correctamente", stockReturned: returned });
  } catch (err) {
    // Dos "Eliminar" a la vez: el segundo ya no la encuentra
    if (err.code === "P2025") return res.status(404).json({ error: "Orden no encontrada" });
    console.error("deleteOrder error:", err);
    res.status(500).json({ error: "Error al eliminar la orden" });
  }
}

// GET /api/orders/my/:id - Detalle completo de un pedido propio
async function getMyOrderById(req, res) {
  try {
    const customerId = req.user.id;
    const orderId    = parseInt(req.params.id);

    const order = await prisma.order.findFirst({
      where: { id: orderId, customerId, status: { in: ["PENDING", "QUOTE_APPROVED", "APPROVED", "PAYMENT_REVIEW"] } },
      include: {
        coupon: { select: { code: true } },
        items: {
          include: {
            product: {
              select: {
                id: true, name: true, images: true, active: true,
                stock: true, stockUnlimited: true,
                price: true, salePrice: true,
                wholesalePrice: true, wholesaleSalePrice: true,
                minQuantity: true,
                visibility: true, // para sanitizeOrdersForCustomer (productos solo mayoristas)
              },
            },
          },
        },
      },
    });

    if (!order) return res.status(404).json({ error: "Pedido no encontrado" });
    hydrateDeletedProducts(order);
    sanitizeOrdersForCustomer(order, await resolvePriceViewer(req, prisma));
    res.json(order);
  } catch (err) {
    console.error("getMyOrderById error:", err);
    res.status(500).json({ error: "Error al obtener el pedido" });
  }
}

// GET /api/orders/my - Historial de pedidos del cliente logueado (PENDING + APPROVED)
async function getMyOrders(req, res) {
  try {
    const customerId = req.user.id;

    // Filtramos por customerId (cuenta del cliente) en lugar de email,
    // para que aparezcan sin importar qué email ingresó en el formulario de checkout.
    // Estados incluidos:
    //   PENDING         — recién hecho, sin pagar (ej. MercadoPago pendiente)
    //   QUOTE_APPROVED  — minorista con efectivo/transferencia (aprobada sin pagar)
    //                     o mayorista con cotización ya aprobada
    //   PAYMENT_REVIEW  — pago en revisión (transferencia con comprobante subido)
    //   APPROVED        — pagada/confirmada
    const orders = await prisma.order.findMany({
      where: {
        customerId,
        status: { in: ["PENDING", "QUOTE_APPROVED", "APPROVED", "PAYMENT_REVIEW"] },
        // Una cotización que todavía no se pagó vive en "Mis cotizaciones", no acá. Antes aparecía
        // en los dos lados: el cliente veía la misma cotización como si ya fuera un pedido hecho
        // ("Pedido #150 · Aprobada s/pagar"), encima con los ítems reales en vez de los publicados.
        // Cuando la paga, confirmCotizacionPayment le cambia el método y pasa a "Mis pedidos" sola.
        NOT: { paymentMethod: "COTIZACION", status: { not: "APPROVED" } },
      },
      include: {
        coupon: { select: { code: true } },
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                images: true,
                active: true,
                stock: true,
                stockUnlimited: true,
                price: true,
                salePrice: true,
                wholesalePrice: true,
                wholesaleSalePrice: true,
                minQuantity: true,
                visibility: true, // para sanitizeOrdersForCustomer (productos solo mayoristas)
              },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    hydrateDeletedProducts(orders);
    sanitizeOrdersForCustomer(orders, await resolvePriceViewer(req, prisma));
    res.json(orders);
  } catch (err) {
    console.error("getMyOrders error:", err);
    res.status(500).json({ error: "Error al obtener el historial de pedidos" });
  }
}

// ── Helpers para modificación post-pago ──────────────────────────────────────

// Si es la primera modificación: guarda el clientSnapshot actual como originalSnapshot
// y marca isModified = true. Solo actúa si la orden todavía no fue modificada.
async function saveOriginalAndMarkModified(orderId, order) {
  if (!order.isModified) {
    // Consultar los items reales de la DB en el momento de la llamada (pre-modificación).
    // Antes usábamos order.clientSnapshot, pero ese campo solo existe en cotizaciones mayoristas
    // y podría estar desactualizado — esto captura el estado real de la orden antes del cambio.
    const preItems = await prisma.orderItem.findMany({
      where:   { orderId },
      include: { product: { select: { name: true, images: true } } },
    });
    // El snapshot ahora es un objeto { items, total, ivaAmount, couponDiscount, shippingCost }
    // para poder mostrar el desglose de precios originales al cliente.
    const snapshot = {
      items: preItems.map((i) => ({
        id:        i.id,
        productId: i.productId,
        // productName/productImage: los productos libres no tienen producto (01/12/2026)
        name:      i.product?.name || i.productName || "",
        price:     i.price,
        currency:  i.currency,
        quantity:  i.quantity,
        image:     i.product?.images?.[0] || i.productImage || null,
      })),
      total:          order.total,
      ivaAmount:      order.ivaAmount      || 0,
      couponDiscount: order.couponDiscount || 0,
      // promoDiscount: descuento por monto del pedido original, para que el "pedido original" que ve el
      // cliente muestre todo lo que se le descontó (ver OrderDetail.jsx)
      promoDiscount:  order.promoDiscount  || 0,
      shippingCost:   order.shippingCost   || 0,
    };
    await prisma.order.update({
      where: { id: orderId },
      data:  { isModified: true, originalSnapshot: snapshot },
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────

// Mueve el stock de una línea de pedido: de la variante si la línea tiene una, si no del producto
// (mismo criterio que tenía cada función que edita líneas). delta > 0 devuelve unidades, < 0 las
// descuenta. Un ítem libre (sin productId) no tiene stock. Pasa por el servicio de stock: no baja de 0,
// no toca los ilimitados, publica o despublica según lo que quede y deja el movimiento en el historial.
async function moveLineStock(line, delta, { orderId, actor, note = null, tx = null }) {
  if (!delta || !line?.productId) return null;
  // Línea sin variante de un producto con variantes (surtido viejo): nunca se descontó del padre, así que
  // tampoco se le devuelve ni se le descuenta (mismo criterio que aprobar y cancelar en updateOrderStatus).
  if (!line.variantId) {
    const db = tx || prisma;
    if (await db.productVariant.count({ where: { productId: line.productId, active: true } })) return null;
  }
  return adjustStock({
    ...(line.variantId ? { variantId: line.variantId } : { productId: line.productId }),
    delta,
    reason: REASONS.EDICION_PEDIDO,
    ref:    { type: "order", id: orderId },
    actor,
    note,
    ...(tx ? { tx } : {}),
  });
}

// PATCH /api/orders/:orderId/items/:itemId - Admin: cambiar cantidad y/o precio de un item
async function updateOrderItem(req, res) {
  try {
    const orderId = parseInt(req.params.orderId);
    const itemId  = parseInt(req.params.itemId);
    const { quantity, price } = req.body;

    if (!quantity || quantity < 1) {
      return res.status(400).json({ error: "La cantidad debe ser al menos 1" });
    }

    // Verificar que el item pertenece a esta orden
    const item = await prisma.orderItem.findFirst({ where: { id: itemId, orderId } });
    if (!item) return res.status(404).json({ error: "Item no encontrado" });

    const order   = await prisma.order.findUnique({ where: { id: orderId } });
    const newQty  = parseInt(quantity);
    const qtyDiff = newQty - item.quantity; // + = aumenta (deducir stock), - = reduce (restaurar stock)

    // ajustaStock: hay stock descontado a nombre de esta orden, así que cambiar una línea tiene que
    // moverlo. Antes la condición era solo APPROVED y se olvidaba de las ventas manuales Pendientes
    // y de las cotizaciones viejas, que descuentan al registrarse: sacarles un producto dejaba esas
    // unidades reservadas para siempre.
    const ajustaStock = order.status === "APPROVED" || order.stockDeducted;
    // Ajustar stock por el delta de cantidad (ítem libre: no hay stock que tocar — antes, con
    // productId null la consulta tiraba error)
    if (ajustaStock && qtyDiff !== 0) {
      await moveLineStock(item, -qtyDiff, { orderId, actor: actorOf(req.user) });
    }
    // saveOriginalAndMarkModified va aparte del stock: marcar el pedido como "modificado"
    // (y guardar cómo estaba) solo tiene sentido si el cliente ya lo vio aprobado. Una venta manual
    // Pendiente que el vendedor sigue corrigiendo no es una modificación post-venta.
    if (order.status === "APPROVED") await saveOriginalAndMarkModified(orderId, order);

    // Actualizar item
    const updateData = { quantity: newQty };
    if (price !== undefined && parseFloat(price) > 0) updateData.price = parseFloat(price);
    // listPrice: precio antes del descuento de esa línea. Se manda null para sacarle el descuento.
    if (req.body.listPrice !== undefined) {
      const lp = parseFloat(req.body.listPrice);
      const precioFinal = updateData.price ?? item.price;
      updateData.listPrice = !isNaN(lp) && lp > precioFinal ? lp : null;
    }
    await prisma.orderItem.update({ where: { id: itemId }, data: updateData });

    // Recalcular total y snapshot
    // COMENTADO: sumaba precio × cantidad de todos los ítems sin mirar la moneda, y descartaba el
    // cupón y el IVA de la orden. Ahora lo hace recalcOrderTotals() (ver el helper).
    // const allItems    = await prisma.orderItem.findMany({ where: { orderId } });
    // const updatedPrice = updateData.price ?? item.price;
    // const newTotal    = allItems.reduce(
    //   (sum, i) => sum + (i.id === itemId ? updatedPrice : i.price) * (i.id === itemId ? newQty : i.quantity), 0
    // );
    // Nota: el cálculo viejo tenía que "parchear" el ítem editado porque leía los ítems ANTES de
    // guardarlos; recalcOrderTotals corre después del update, así que ya lee el valor nuevo.
    const totalsData = await recalcOrderTotals(orderId);
    const snapshot = await buildSnapshot(orderId);

    // publicarSnapshot: el cliente solo ve clientSnapshot. En un pedido normal es la foto de lo que
    // se aprobó, así que se republica solo si está APPROVED. Una cotización, en cambio, se edita
    // mientras el cliente ya la tiene a la vista y su total se recalcula en cada guardado: si acá no
    // se republicaba, veía el total con descuento pero las líneas al precio de lista, sin desglose.
    const publicarSnapshot = order.status === "APPROVED" || order.paymentMethod === "COTIZACION";

    const updatedOrder = await prisma.order.update({
      where: { id: orderId },
      data:  { ...totalsData, ...(publicarSnapshot ? { clientSnapshot: snapshot } : {}) },
      // Antes: include: { items: { include: { product: { select: { id: true, name: true, images: true } } } } },
      // Comentado: ese select recortado hacía que el panel de cotizaciones perdiera supplier/slug al
      // guardar una cantidad o un precio (el front pisa la orden en memoria con esta respuesta).
      include: ORDER_WITH_ITEMS_INCLUDE,
    });

    // Mismo post-procesado que el listado: variantes en vivo + producto reconstruido si fue borrado
    await attachVariantDetails(updatedOrder);
    hydrateDeletedProducts(updatedOrder);

    res.json(updatedOrder);
  } catch (err) {
    console.error("updateOrderItem error:", err);
    res.status(500).json({ error: "Error al actualizar el item" });
  }
}

// PATCH /api/orders/:orderId/items/:itemId/supplier - Admin: proveedor de UNA línea para este pedido
// (OrderItem.supplierId; null = vuelve al de la variante o al del producto). Lo usa el selector de
// proveedor de Cotizaciones cuando la línea ya tenía uno elegido en "Modificar pedido". Aparte de
// updateOrderItem a propósito: es un dato interno de la compra, así que no recalcula totales, no marca
// el pedido como modificado ni cambia lo que ve el cliente (01/12/2026).
async function updateOrderItemSupplier(req, res) {
  try {
    const orderId = parseInt(req.params.orderId);
    const itemId  = parseInt(req.params.itemId);
    if (isNaN(orderId) || isNaN(itemId)) return res.status(400).json({ error: "Pedido o línea inválidos" });
    const raw = req.body?.supplierId;
    const supplierId = raw === "" || raw === null || raw === undefined ? null : parseInt(raw, 10);
    if (supplierId !== null && isNaN(supplierId)) return res.status(400).json({ error: "Proveedor inválido" });

    const item = await prisma.orderItem.findFirst({ where: { id: itemId, orderId } });
    if (!item) return res.status(404).json({ error: "Item no encontrado" });
    if (!item.productId) return res.status(400).json({ error: "Los productos libres no tienen proveedor" });
    if (supplierId !== null && !(await prisma.supplier.findUnique({ where: { id: supplierId }, select: { id: true } }))) {
      return res.status(400).json({ error: "El proveedor elegido ya no existe" });
    }

    const updated = await prisma.orderItem.update({
      where:  { id: itemId },
      data:   { supplierId },
      select: { id: true, supplierId: true, supplier: { select: SUPPLIER_SELECT } },
    });
    res.json(updated);
  } catch (err) {
    console.error("updateOrderItemSupplier error:", err);
    res.status(500).json({ error: "Error al cambiar el proveedor" });
  }
}

// DELETE /api/orders/:orderId/items/:itemId - Admin: eliminar un item de una orden
async function deleteOrderItem(req, res) {
  try {
    const orderId = parseInt(req.params.orderId);
    const itemId  = parseInt(req.params.itemId);

    const item = await prisma.orderItem.findFirst({ where: { id: itemId, orderId } });
    if (!item) return res.status(404).json({ error: "Item no encontrado" });

    const order = await prisma.order.findUnique({ where: { id: orderId } });

    // ajustaStock: hay stock descontado a nombre de esta orden, así que cambiar una línea tiene que
    // moverlo. Antes la condición era solo APPROVED y se olvidaba de las ventas manuales Pendientes
    // y de las cotizaciones viejas, que descuentan al registrarse: sacarles un producto dejaba esas
    // unidades reservadas para siempre.
    const ajustaStock = order.status === "APPROVED" || order.stockDeducted;
    // Restaurar el stock del ítem eliminado (ítem libre: nada que devolver)
    if (ajustaStock) {
      await moveLineStock(item, item.quantity, { orderId, actor: actorOf(req.user), note: "Línea sacada del pedido" });
    }
    // saveOriginalAndMarkModified va aparte del stock: marcar el pedido como "modificado"
    // (y guardar cómo estaba) solo tiene sentido si el cliente ya lo vio aprobado. Una venta manual
    // Pendiente que el vendedor sigue corrigiendo no es una modificación post-venta.
    if (order.status === "APPROVED") await saveOriginalAndMarkModified(orderId, order);

    await prisma.orderItem.delete({ where: { id: itemId } });

    // Antes: const allItems = ...; const newTotal = allItems.reduce((s, i) => s + i.price * i.quantity, 0);
    // Comentado por lo mismo que en updateOrderItem: mezclaba monedas y borraba cupón e IVA.
    const totalsData = await recalcOrderTotals(orderId);
    const snapshot = await buildSnapshot(orderId);

    // publicarSnapshot: el cliente solo ve clientSnapshot. En un pedido normal es la foto de lo que
    // se aprobó, así que se republica solo si está APPROVED. Una cotización, en cambio, se edita
    // mientras el cliente ya la tiene a la vista y su total se recalcula en cada guardado: si acá no
    // se republicaba, veía el total con descuento pero las líneas al precio de lista, sin desglose.
    const publicarSnapshot = order.status === "APPROVED" || order.paymentMethod === "COTIZACION";

    const updatedOrder = await prisma.order.update({
      where: { id: orderId },
      data:  { ...totalsData, ...(publicarSnapshot ? { clientSnapshot: snapshot } : {}) },
      // Antes: include: { items: { include: { product: { select: { id: true, name: true, images: true } } } } },
      // Comentado por el mismo motivo que en updateOrderItem: faltaban supplier/slug en la respuesta.
      include: ORDER_WITH_ITEMS_INCLUDE,
    });

    await attachVariantDetails(updatedOrder);
    hydrateDeletedProducts(updatedOrder);

    res.json(updatedOrder);
  } catch (err) {
    console.error("deleteOrderItem error:", err);
    res.status(500).json({ error: "Error al eliminar el item" });
  }
}

// POST /api/orders/:id/items - Admin: agregar un nuevo producto a un pedido existente
async function addItemToOrder(req, res) {
  try {
    const orderId = parseInt(req.params.id);
    const { productId, variantId, quantity, price: priceOverride } = req.body;

    if (!productId || !quantity || parseInt(quantity) < 1) {
      return res.status(400).json({ error: "productId y quantity son requeridos" });
    }

    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) return res.status(404).json({ error: "Orden no encontrada" });

    const product = await prisma.product.findUnique({ where: { id: parseInt(productId) } });
    if (!product) return res.status(404).json({ error: "Producto no encontrado" });

    const qty = parseInt(quantity);
    // El stock solo se toca si el pedido ya está APPROVED (mismo criterio que updateOrderItem y
    // deleteOrderItem). En una COTIZACIÓN PENDING el stock se descuenta recién al aprobarla, así que
    // descontarlo acá provocaba un doble descuento.
    const isApproved = order.status === "APPROVED";
    // ajustaStock: ídem updateOrderItem — hay stock a nombre de esta orden, así que sumar un
    // producto tiene que descontarlo. Una cotización no reserva nada, así que no toca stock.
    const ajustaStock = isApproved || order.stockDeducted;
    // Precio por defecto según el tipo de cliente de la orden (una cotización mayorista debe tomar
    // el precio mayorista, no el minorista). Si el admin manda price, ese manda.
    const isMayoristaOrder = order.customerType === "MAYORISTA";
    // Antes: una fórmula propia (wholesaleSalePrice ?? wholesalePrice ?? salePrice ?? price, y la
    // variante heredaba la oferta del producto). Un mayorista sin precio mayorista cargado se llevaba
    // la oferta minorista y no se aplicaban los tramos por cantidad. Ahora, la misma regla que el
    // checkout y el carrito (utils/pricing.js). Si el admin manda price, ese manda.
    // const productBasePrice = isMayoristaOrder
    //   ? (product.wholesaleSalePrice ?? product.wholesalePrice ?? product.salePrice ?? product.price)
    //   : (product.salePrice ?? product.price);
    let variant      = null;
    let variantLabel = null;

    if (variantId) {
      variant = await prisma.productVariant.findUnique({ where: { id: parseInt(variantId) } });
      // Antes solo se miraba que existiera: se podía cargar la variante de otro producto o una apagada.
      // Mismo control que la venta a mano y la aprobación de cotizaciones.
      if (!variant || variant.productId !== product.id || !variant.active) {
        return res.status(400).json({ error: `Variante inválida para "${product.name}"` });
      }
      const combo  = Array.isArray(variant.combination) ? variant.combination : JSON.parse(String(variant.combination || "[]"));
      variantLabel = combo.map((c) => `${c.name}: ${c.value}`).join(" / ") || null;
      if (!variant.stockUnlimited && variant.stock < qty) {
        return res.status(400).json({ error: `Stock insuficiente para "${product.name}" (${variantLabel}). Disponible: ${variant.stock}` });
      }
    } else {
      const activeVariants = await prisma.productVariant.findMany({
        where:  { productId: product.id, active: true },
        select: { stock: true, stockUnlimited: true },
      });
      if (activeVariants.length > 0) {
        // Producto con variantes y sin variante elegida. Antes se miraba el stock del producto padre
        // (que con variantes es 0): "Stock insuficiente. Disponible: 0" y no se podía agregar.
        // Si el pedido ya descontó stock hay que saber de qué variante sale. Una cotización que todavía
        // no lo descontó puede ir sin variante, como en el checkout: el admin la asigna al aprobarla,
        // y el stock que cuenta es la suma de las variantes.
        if (ajustaStock) {
          return res.status(400).json({ error: `Elegí la variante de "${product.name}"` });
        }
        if (!activeVariants.some((v) => v.stockUnlimited)) {
          const totalVariantStock = activeVariants.reduce((sum, v) => sum + v.stock, 0);
          if (totalVariantStock < qty) {
            return res.status(400).json({ error: `Stock insuficiente para "${product.name}". Stock total de sus variantes: ${totalVariantStock}` });
          }
        }
      } else if (!product.stockUnlimited && product.stock < qty) {
        return res.status(400).json({ error: `Stock insuficiente para "${product.name}". Disponible: ${product.stock}` });
      }
    }

    // El stock se mueve después de validar todo (antes se descontaba en el medio de las validaciones), por
    // el servicio de stock: no baja de 0, respeta el ilimitado, despublica si no queda nada y queda en el
    // historial con el número de este pedido.
    if (ajustaStock) {
      await moveLineStock({ productId: product.id, variantId: variant ? variant.id : null }, -qty, {
        orderId, actor: actorOf(req.user), note: "Producto agregado al pedido",
      });
    }

    const finalPrice        = priceOverride ? parseFloat(priceOverride) : effectiveUnitPrice({ product, variant, isMayorista: isMayoristaOrder, quantity: qty });
    const resolvedVariantId = variant ? variant.id : null;
    const variantSku        = variant ? (variant.sku || null) : null;

    // Guardar el snapshot ANTES de crear el nuevo item para que refleje el estado previo a la
    // modificación. Solo aplica a pedidos ya aprobados (una cotización PENDING todavía se está
    // armando: no es una "modificación post-pago" que el cliente deba ver como tal).
    if (isApproved) await saveOriginalAndMarkModified(orderId, order);

    await prisma.orderItem.create({
      // currency: faltaba, igual que en modifyOrder — un producto en dólares agregado a una
      // cotización quedaba guardado como pesos (default ARS del schema).
      data: { orderId, productId: product.id, quantity: qty, price: finalPrice, currency: effectiveCurrency({ product }), variantId: resolvedVariantId, variantLabel, variantSku },
    });

    // Antes: const allItems = ...; const newTotal = allItems.reduce((s, i) => s + i.price * i.quantity, 0);
    // Comentado: ídem los otros — sin monedas separadas y pisando el cupón y el IVA.
    const totalsData = await recalcOrderTotals(orderId);
    const snapshot  = await buildSnapshot(orderId);

    const updatedOrder = await prisma.order.update({
      where: { id: orderId },
      data:  { ...totalsData, clientSnapshot: snapshot },
      // Antes: include: { items: { include: { product: { select: { id: true, name: true, images: true } } } } },
      // Comentado por el mismo motivo que en updateOrderItem: faltaban supplier/slug en la respuesta.
      include: ORDER_WITH_ITEMS_INCLUDE,
    });

    await attachVariantDetails(updatedOrder);
    hydrateDeletedProducts(updatedOrder);

    res.json(updatedOrder);
  } catch (err) {
    console.error("addItemToOrder error:", err);
    res.status(500).json({ error: "Error al agregar el producto" });
  }
}

// COMENTADO: esta primera versión de modifyOrder es una versión simplificada que no maneja IVA ni
// visibilidad de producto al devolver stock en eliminaciones. La versión completa y activa está
// definida más abajo (línea ~1790). En JS, la segunda declaración de función con el mismo nombre
// sobreescribe la primera, así que esta quedó como código muerto. Se comenta para evitar confusión.
/*
// POST /api/orders/:id/modify - Admin: modificación batch de un pedido (agrega/edita/elimina items)
// Body: { items: [{ itemId?, productId, quantity, price, variantId?, variantLabel? }] }
// Items con itemId = existentes (update). Items sin itemId = nuevos (add). Items actuales ausentes = eliminados.
async function modifyOrder(req, res) {
  try {
    const orderId = parseInt(req.params.id);
    const { items: newItems } = req.body;

    if (!Array.isArray(newItems) || newItems.length === 0) {
      return res.status(400).json({ error: "Se requiere al menos un producto" });
    }

    const order = await prisma.order.findUnique({ where: { id: orderId }, include: { items: true } });
    if (!order) return res.status(404).json({ error: "Orden no encontrada" });

    const currentItems  = order.items;
    const newItemIdSet  = new Set(newItems.filter((i) => i.itemId).map((i) => parseInt(i.itemId)));

    // Eliminar items que ya no están en la nueva lista
    for (const item of currentItems) {
      if (!newItemIdSet.has(item.id)) {
        if (order.status === "APPROVED") {
          if (item.variantId) {
            const v = await prisma.productVariant.findUnique({ where: { id: item.variantId } });
            if (v && !v.stockUnlimited) {
              await prisma.productVariant.update({ where: { id: v.id }, data: { stock: v.stock + item.quantity } });
              await syncProductVisibility(v.productId);
            }
          } else {
            const p = await prisma.product.findUnique({ where: { id: item.productId } });
            if (p && !p.stockUnlimited) {
              await prisma.product.update({ where: { id: p.id }, data: { stock: p.stock + item.quantity } });
              await syncProductVisibility(p.id);
            }
          }
        }
        await prisma.orderItem.delete({ where: { id: item.id } });
      }
    }

    // Actualizar items existentes (con itemId)
    for (const ni of newItems.filter((i) => i.itemId)) {
      const cur = currentItems.find((i) => i.id === parseInt(ni.itemId));
      if (!cur) continue;
      const newQty  = parseInt(ni.quantity);
      const qtyDiff = newQty - cur.quantity;
      if (order.status === "APPROVED" && qtyDiff !== 0) {
        if (cur.variantId) {
          const v = await prisma.productVariant.findUnique({ where: { id: cur.variantId } });
          if (v && !v.stockUnlimited) {
            await prisma.productVariant.update({ where: { id: v.id }, data: { stock: Math.max(0, v.stock - qtyDiff) } });
            await syncProductVisibility(v.productId);
          }
        } else {
          const p = await prisma.product.findUnique({ where: { id: cur.productId } });
          if (p && !p.stockUnlimited) {
            await prisma.product.update({ where: { id: p.id }, data: { stock: Math.max(0, p.stock - qtyDiff) } });
            await syncProductVisibility(p.id);
          }
        }
      }
      await prisma.orderItem.update({ where: { id: cur.id }, data: { quantity: newQty, price: parseFloat(ni.price) } });
    }

    // Agregar items nuevos (sin itemId)
    for (const ni of newItems.filter((i) => !i.itemId)) {
      const product = await prisma.product.findUnique({ where: { id: parseInt(ni.productId) } });
      if (!product) continue;
      const qty = parseInt(ni.quantity);
      if (ni.variantId) {
        const v = await prisma.productVariant.findUnique({ where: { id: parseInt(ni.variantId) } });
        if (v && !v.stockUnlimited) {
          await prisma.productVariant.update({ where: { id: v.id }, data: { stock: Math.max(0, v.stock - qty) } });
          await syncProductVisibility(product.id);
        }
      } else if (!product.stockUnlimited) {
        await prisma.product.update({ where: { id: product.id }, data: { stock: Math.max(0, product.stock - qty) } });
        await syncProductVisibility(product.id);
      }
      await prisma.orderItem.create({
        data: {
          orderId, productId: product.id, quantity: qty, price: parseFloat(ni.price),
          variantId: ni.variantId ? parseInt(ni.variantId) : null,
          variantLabel: ni.variantLabel || null,
        },
      });
    }

    // Marcar como modificado, recalcular total y snapshot
    await saveOriginalAndMarkModified(orderId, order);
    // Antes: const allItems = ...; const newTotal = allItems.reduce((s, i) => s + i.price * i.quantity, 0);
    // Comentado: ídem los otros — sin monedas separadas y pisando el cupón y el IVA.
    const totalsData = await recalcOrderTotals(orderId);
    const snapshot = await buildSnapshot(orderId);

    const updatedOrder = await prisma.order.update({
      where: { id: orderId },
      data:  { ...totalsData, clientSnapshot: snapshot },
      include: {
        items: { include: { product: { select: { id: true, name: true, images: true } } } },
        coupon: { select: { code: true, discountType: true, discountValue: true } },
      },
    });

    res.json(updatedOrder);
  } catch (err) {
    console.error("modifyOrder error:", err);
    res.status(500).json({ error: "Error al modificar el pedido" });
  }
}
*/

// GET /api/orders/my-quotes - Cotizaciones enviadas por el cliente MAYORISTA
async function getMyCotizaciones(req, res) {
  try {
    const customerId = req.user.id;

    const orders = await prisma.order.findMany({
      where: {
        customerId,
        paymentMethod: "COTIZACION",
        // Las APPROVED ya aparecen en la pestaña Pedidos — excluirlas de Cotizaciones
        status: { not: "APPROVED" },
      },
      orderBy: { createdAt: "desc" },
    });

    // El cliente siempre ve clientSnapshot (versión publicada por el admin).
    // Si no hay snapshot (orden recién creada), se retorna array vacío como items.
    const result = orders.map((o) => ({
      ...o,
      items: Array.isArray(o.clientSnapshot) ? o.clientSnapshot : [],
    }));

    res.json(result);
  } catch (err) {
    console.error("getMyCotizaciones error:", err);
    res.status(500).json({ error: "Error al obtener las cotizaciones" });
  }
}

// ── Helper: recalcular los totales de una orden desde sus ítems ───────────────
// Devuelve el objeto `data` listo para pasarle a prisma.order.update().
//
// POR QUÉ: había SEIS lugares que recalculaban el total al editar una cotización (cambiar una
// cantidad, cambiar un precio, borrar un ítem, agregar un ítem, reemplazar ítems, y el ajuste
// automático por falta de stock) y todos hacían lo mismo:
//     total = Σ precio × cantidad
// Eso tenía dos problemas: (1) sumaba pesos y dólares en un mismo número, y (2) PISABA el cupón y
// el IVA — una cotización con 10% de descuento volvía al precio de lista con solo tocarle una
// cantidad, y el descuento seguía figurando en pantalla aunque ya no estuviera aplicado.
//
// Ahora los seis usan esta función, que recalcula con computeOrderTotals(): cada moneda por su
// lado y en el orden correcto — (subtotal − cupón) + IVA sobre la base ya descontada.
// overrideManual: { type, value } | null → si viene, reemplaza al descuento manual guardado (lo usa
// la edición del pedido, donde el vendedor puede cambiarlo en el mismo guardado).
// overrideShipping: costo de envío nuevo, si es lo que se está cambiando (si no, el que ya tenía el pedido).
// Antes no miraba el envío: modificar un pedido se lo sacaba del total.
// overrideInvoice: true/false si en este guardado se prende o se apaga el IVA ("Agregar IVA" de
// "Modificar pedido"); si no viene, el que ya tenía el pedido. Devuelve también wantsInvoice.
// overridePromo: { id, rule } para agregarle la promo al pedido, null para sacársela ("Aplicar promo" de
// "Modificar pedido"). Si no viene, se mantiene la que tenía, con SUS escalones (Order.promoRule): el %
// se recalcula con el subtotal nuevo, aunque la promo ya haya terminado.
// Antes: async function recalcOrderTotals(orderId, overrideManual = undefined, overrideShipping = undefined, overrideInvoice = undefined) {
async function recalcOrderTotals(orderId, overrideManual = undefined, overrideShipping = undefined, overrideInvoice = undefined, overridePromo = undefined) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items:  { select: { productId: true, price: true, quantity: true, currency: true } },
      coupon: { select: { discountType: true, discountValue: true } },
    },
  });
  if (!order) return {};

  const manual = overrideManual !== undefined
    ? overrideManual
    : parseManualDiscount(order.manualDiscountType, order.manualDiscountValue);

  // Las alícuotas solo se consultan si la orden lleva factura.
  const conIva = overrideInvoice !== undefined ? overrideInvoice : !!order.wantsInvoice;
  let ivaRates = null;
  if (conIva) {
    const prods = await prisma.product.findMany({
      // filter(Boolean): los ítems libres no tienen producto (van al 21%). Antes se mandaba el null
      // en la lista; no pasaba porque solo el checkout llevaba IVA, y ahora también la venta a mano.
      where:  { id: { in: [...new Set(order.items.map((i) => i.productId).filter(Boolean))] } },
      select: { id: true, ivaRate: true },
    });
    ivaRates = Object.fromEntries(prods.map((p) => [p.id, p.ivaRate ?? 21]));
  }

  const shippingCost = overrideShipping !== undefined ? overrideShipping : (order.shippingCost || 0);
  const promoRule = overridePromo !== undefined ? (overridePromo?.rule || null) : (order.promoRule || null);
  // Antes: const t = computeOrderTotals({ items: order.items, coupon: order.coupon, ivaRates, manualDiscount: manual, shippingCost });
  const t = computeOrderTotals({ items: order.items, coupon: order.coupon, ivaRates, manualDiscount: manual, shippingCost, promo: promoRule });

  // Campos de la promo: se escriben si el pedido la tiene, o si en este guardado se agrega o se saca.
  // Un pedido sin promo no los toca (quedan en null, como siempre).
  let promoData = {};
  if (overridePromo) {
    promoData = { promoId: overridePromo.id, promoRule: overridePromo.rule, promoPercent: t.promoPercent, promoDiscount: t.promoDiscountArs };
  } else if (overridePromo === null) {
    promoData = { promoId: null, promoRule: Prisma.DbNull, promoPercent: null, promoDiscount: null };
  } else if (order.promoRule) {
    promoData = { promoPercent: t.promoPercent, promoDiscount: t.promoDiscountArs };
  }

  return {
    ...promoData,
    total:     t.totalArs,
    ...(overrideInvoice !== undefined ? { wantsInvoice: conIva } : {}),
    // Descuento manual: se recalcula siempre (si es un %, el monto cambia cuando cambian los ítems).
    ...(overrideManual !== undefined ? { manualDiscountType: manual?.type ?? null, manualDiscountValue: manual?.value ?? null } : {}),
    manualDiscount:    t.manualDiscountArs || null,
    manualDiscountUsd: t.hasUsd ? (t.manualDiscountUsd || null) : null,
    // Sin IVA: si se acaba de apagar, queda en 0; si nunca tuvo, se deja lo que había (como siempre).
    ivaAmount: conIva ? t.ivaAmountArs : (overrideInvoice === false ? 0 : (order.ivaAmount || 0)),
    // El descuento solo se toca si la orden tiene un cupón aplicado.
    ...(order.couponId ? { couponDiscount: t.couponDiscountArs } : {}),
    // Los campos en dólares solo se escriben si el pedido tiene ítems en dólares. Un pedido 100%
    // en pesos los deja en null y se comporta exactamente como antes.
    ...(t.hasUsd ? {
      totalUsd:     t.totalUsd,
      ivaAmountUsd: conIva ? t.ivaAmountUsd : 0,
      ...(order.couponId ? { couponDiscountUsd: t.couponDiscountUsd } : {}),
    } : {}),
  };
}

// ── Helper: descuento manual que llega del panel ──────────────────────────────
// Devuelve { type, value } listo para computeOrderTotals, o null si no hay descuento.
// type: "PERCENTAGE" (0-100) | "FIXED" (monto en pesos). Cualquier cosa rara → null.
function parseManualDiscount(type, value) {
  const v = parseFloat(value);
  if (!type || isNaN(v) || v <= 0) return null;
  const t = type === "PERCENTAGE" || type === "FIXED" ? type : null;
  if (!t) return null;
  return { type: t, value: t === "PERCENTAGE" ? Math.min(100, v) : v };
}

// ── Helper: crear snapshot de items actuales de una orden ─────────────────────
async function buildSnapshot(orderId) {
  const items = await prisma.orderItem.findMany({
    where:   { orderId },
    include: { product: { select: { name: true, images: true } } },
  });
  return items.map((i) => ({
    id:        i.id,
    productId: i.productId,
    // Antes: name/image salían solo de i.product. Un ítem "libre" (los que el admin escribe a mano
    // en una venta o cotización manual, sin productId) o un producto borrado quedaban con nombre
    // vacío e imagen null en la pantalla del cliente. productName/productImage son el snapshot que
    // guarda la propia línea.
    name:      i.product?.name || i.productName || "",
    price:     i.price,
    // listPrice: precio antes del descuento de esa línea (null si no tiene). Lo usa la pantalla del
    // cliente para mostrarlo tachado al lado del precio con descuento.
    listPrice: i.listPrice ?? null,
    currency:  i.currency,
    quantity:  i.quantity,
    image:     i.product?.images?.[0] || i.productImage || null,
    // variantLabel: la variante de esa línea. La pantalla del cliente ya la muestra y oculta las
    // que asigna el admin al aprobar (variantByAdmin), así que se mandan las dos.
    variantLabel:   i.variantLabel || null,
    variantByAdmin: i.variantByAdmin,
  }));
}

// ── Helper: crear notificación para el cliente ────────────────────────────────
async function createNotification(customerId, orderId, type, message) {
  if (!customerId) return; // No notificar si la orden no está vinculada a cuenta
  const notification = await prisma.notification.create({
    data: { customerId, orderId, type, message },
  });
  // Pushear en tiempo real si el cliente tiene una conexión SSE activa
  // Si no está conectado, no pasa nada — verá la notificación cuando abra la app
  pushToClient(customerId, { type: "notification", notification });
}

// POST /api/orders/:id/publish - Admin: publica cambios de items al cliente
// Actualiza clientSnapshot + crea notificación + envía email
async function publishCotizacion(req, res) {
  try {
    const orderId    = parseInt(req.params.id);
    // notify: si es false, se publica el snapshot SIN crear la notificación in-app al cliente
    // ("Publicar sin notificar"). Mismo criterio que approveCotizacion. Default true.
    // Antes: const { adminNotes } = req.body;
    const { adminNotes, notify = true } = req.body;

    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) return res.status(404).json({ error: "Orden no encontrada" });

    const snapshot = await buildSnapshot(orderId);
    // Antes: const total = snapshot.reduce((s, i) => s + i.price * i.quantity, 0);
    // Comentado: mismo problema — al publicarle los cambios al cliente se recalculaba el total a
    // precio de lista, mezclando monedas y descartando el cupon y el IVA.
    const totalsData = await recalcOrderTotals(orderId);

    const updated = await prisma.order.update({
      where: { id: orderId },
      data:  { clientSnapshot: snapshot, adminNotes: adminNotes || null, ...totalsData },
    });

    // Notificar al cliente (solo si notify !== false)
    if (notify !== false) {
      await createNotification(
        order.customerId,
        orderId,
        "COTIZACION_ACTUALIZADA",
        `Tu cotización #${orderId} fue actualizada por el vendedor.${adminNotes ? " Nota: " + adminNotes : ""}`
      );
    }

    res.json(updated);
  } catch (err) {
    console.error("publishCotizacion error:", err);
    res.status(500).json({ error: "Error al publicar la cotización" });
  }
}

// POST /api/orders/:id/approve - Admin: aprueba la cotización
// Body: { adminNotes?, variantAssignments?: [{ itemId, variantId, quantity }] }
// variantAssignments: para items de productos con variantes, el admin indica qué variante
// se va a enviar (y en qué cantidad). El stock se descuenta de esas variantes.
async function approveCotizacion(req, res) {
  try {
    const orderId = parseInt(req.params.id);
    // notify: si es false, se aprueba SIN crear la notificación in-app al cliente (default true).
    const { adminNotes, variantAssignments = [], notify = true } = req.body;

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: { include: { product: { select: { id: true, name: true } } } } },
    });
    if (!order) return res.status(404).json({ error: "Orden no encontrada" });

    // Procesar asignaciones de variantes: validar y descontar stock
    if (variantAssignments.length > 0) {
      // Agrupar por itemId para validar que el total asignado coincida con lo pedido
      const byItem = {};
      for (const a of variantAssignments) {
        const key = String(a.itemId);
        if (!byItem[key]) byItem[key] = [];
        byItem[key].push(a);
      }

      for (const [itemIdStr, assignments] of Object.entries(byItem)) {
        const itemId = parseInt(itemIdStr);
        const orderItem = order.items.find((i) => i.id === itemId);
        if (!orderItem) continue;

        const totalAssigned = assignments.reduce((sum, a) => sum + parseInt(a.quantity), 0);
        if (totalAssigned !== orderItem.quantity) {
          return res.status(400).json({
            error: `La cantidad asignada para "${orderItem.product?.name}" (${totalAssigned}) no coincide con lo pedido (${orderItem.quantity})`,
          });
        }

        // Descontar stock de cada variante asignada
        for (const a of assignments) {
          const variant = await prisma.productVariant.findUnique({ where: { id: parseInt(a.variantId) } });
          if (!variant) return res.status(400).json({ error: `Variante ${a.variantId} no encontrada` });
          // Antes no se miraba: se podía asignar la variante de OTRO producto o una desactivada.
          if (variant.productId !== orderItem.productId || !variant.active) {
            return res.status(400).json({ error: `La variante ${a.variantId} no es una opción activa de "${orderItem.product?.name}"` });
          }
          const qty = parseInt(a.quantity);
          if (!(qty > 0)) {
            return res.status(400).json({ error: `Cantidad inválida en la asignación de "${orderItem.product?.name}"` });
          }
          if (!variant.stockUnlimited && variant.stock < qty) {
            const combo = Array.isArray(variant.combination)
              ? variant.combination.map((c) => c.value).join(" / ")
              : String(a.variantId);
            return res.status(400).json({
              error: `Stock insuficiente en "${combo}" para "${orderItem.product?.name}". Disponible: ${variant.stock}, requerido: ${qty}`,
            });
          }
          // COMENTADO: acá se descontaba el stock de la variante al asignarla. Aprobar una
          // cotización es acordar el precio, no cobrarla: el stock se descuenta cuando la orden
          // pasa a APPROVED. La validación de stock de arriba se mantiene, así que no se puede
          // asignar una variante que no tenga unidades.
          // if (!variant.stockUnlimited) {
          //   await prisma.productVariant.update({
          //     where: { id: variant.id },
          //     data:  { stock: Math.max(0, variant.stock - qty) },
          //   });
          //   await syncProductVisibility(variant.productId);
          // }
        }

        // Una línea por variante asignada. Antes, con más de una (surtido), la línea quedaba SIN
        // variante y el reparto solo como texto ("Color: Negro × 10u | Color: Rojo × 10u"): al cobrarla
        // nadie podía descontar el stock de cada variante, y el descuento del producto padre (que con
        // variantes es 0) terminaba recortando y cancelando pedidos de otros clientes. Ahora la línea
        // original se queda con la primera variante y por cada una de las otras se crea una línea igual
        // (mismo precio, costo y proveedor). Si se asigna dos veces la misma variante, se suman.
        // Antes: if (assignments.length === 1) { variantId + label } else { variantId null + label con
        // el reparto } y un solo orderItem.update.
        const qtyByVariant = new Map();
        for (const a of assignments) {
          const vid = parseInt(a.variantId);
          qtyByVariant.set(vid, (qtyByVariant.get(vid) || 0) + parseInt(a.quantity));
        }
        let firstLine = true;
        for (const [variantId, quantity] of qtyByVariant) {
          const v = await prisma.productVariant.findUnique({ where: { id: variantId }, select: { combination: true, sku: true } });
          const combo = !v ? [] : Array.isArray(v.combination) ? v.combination : JSON.parse(String(v.combination));
          const variantData = {
            variantId,
            variantLabel: combo.map((c) => `${c.name}: ${c.value}`).join(" / ") || null,
            variantSku:   v?.sku || null,
            // variantByAdmin: true → marca que esta variante la asignó el admin, no el cliente.
            // Así el front no la copia al repetir pedido ni la muestra al cliente (salvo que el
            // producto haya quedado partido en varias líneas: ver QuotationHistory/OrderHistory).
            variantByAdmin: true,
          };
          if (firstLine) {
            await prisma.orderItem.update({ where: { id: itemId }, data: { ...variantData, quantity } });
            firstLine = false;
          } else {
            await prisma.orderItem.create({
              data: {
                orderId,
                productId:    orderItem.productId,
                quantity,
                price:        orderItem.price,
                listPrice:    orderItem.listPrice,
                cost:         orderItem.cost,
                supplierId:   orderItem.supplierId,
                currency:     orderItem.currency,
                productName:  orderItem.productName,
                productImage: orderItem.productImage,
                ...variantData,
              },
            });
          }
        }
      }
    }

    // Publicar snapshot con el estado actual y marcar como QUOTE_APPROVED
    const snapshot = await buildSnapshot(orderId);
    // Antes: const total = snapshot.reduce((s, i) => s + i.price * i.quantity, 0);
    // Comentado: al APROBAR la cotizacion se fijaba el total a pagar sumando las lineas a precio de
    // lista — mezclando monedas y borrando el cupon y el IVA. O sea que aprobar una cotizacion con
    // descuento le devolvia el precio sin descuento justo antes de que el cliente pague.
    const totalsData = await recalcOrderTotals(orderId);

    // QUOTE_APPROVED: admin confirmó la cotización, el cliente debe pagar.
    // Solo pasa a APPROVED cuando se confirma el pago (manual o via webhook).
    const updated = await prisma.order.update({
      where: { id: orderId },
      // stockDeducted NO se toca acá a propósito. Aprobar una cotización ya no descuenta stock,
      // así que las nuevas se quedan en false; pero una cotización VIEJA, de antes del cambio, ya
      // tiene su stock reservado y pisarlo con false haría que se descontara de nuevo al cobrarla.
      // Antes esta línea ponía stockDeducted: true porque acá arriba se restaba el stock de las
      // variantes asignadas.
      data:  { status: "QUOTE_APPROVED", clientSnapshot: snapshot, adminNotes: adminNotes || null, ...totalsData },
    });

    // Solo notificar al cliente si notify !== false ("Aprobar sin notificar" lo saltea).
    if (notify !== false) {
      await createNotification(
        order.customerId,
        orderId,
        "COTIZACION_APROBADA",
        `¡Tu cotización #${orderId} fue aprobada! Ya podés proceder con el pago.${adminNotes ? " Nota: " + adminNotes : ""}`
      );
    }

    res.json(updated);
  } catch (err) {
    console.error("approveCotizacion error:", err);
    res.status(500).json({ error: "Error al aprobar la cotización" });
  }
}

// PUT /api/orders/my-quotes/:id/items — El CLIENTE modifica su propia cotización
// Recibe la lista completa de líneas como queda: { items: [{ id?, productId?, quantity }] }
//   · con id  → línea que ya estaba: solo se le puede cambiar la cantidad (el precio lo pone la tienda)
//   · con productId → producto que agrega el cliente: el precio SIEMPRE se calcula acá, nunca se
//     acepta el que mande el navegador
//   · las líneas que no vengan se eliminan de la cotización
// Al terminar, la cotización vuelve a PENDING: el admin revisa precios, stock y variantes y la
// aprueba de nuevo. Hasta entonces el cliente no puede pagarla.
async function updateMyQuoteItems(req, res) {
  try {
    const orderId    = parseInt(req.params.id);
    const customerId = req.user.id;
    const { items }  = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "La cotización tiene que quedar con al menos un producto. Si no querés ninguno, cancelala." });
    }

    const order = await prisma.order.findFirst({
      where:   { id: orderId, customerId, paymentMethod: "COTIZACION" },
      include: { items: true },
    });
    if (!order) return res.status(404).json({ error: "Cotización no encontrada" });

    // Editable mientras no esté pagada ni resuelta: PENDING (en revisión) o QUOTE_APPROVED (aprobada
    // y esperando el pago). Una vez que el cliente confirmó el pago ya no se toca.
    if (!["PENDING", "QUOTE_APPROVED"].includes(order.status)) {
      return res.status(400).json({ error: "Esta cotización ya no se puede modificar. Escribinos y la vemos juntos." });
    }

    // baseItemIds: las líneas que el cliente vio al empezar a editar (01/12/2026). Las líneas que no vienen
    // se borran, así que si la tienda agregó una mientras tanto, guardar con la copia vieja la borraba sin
    // que el cliente la hubiera visto. Si hay una línea que no estaba en su copia: 409 y la pantalla la
    // recarga. (No se compara updatedAt: cambia también cuando el admin solo abre la cotización.)
    // Sin baseItemIds (una pestaña con la versión anterior de la tienda) se sigue como antes.
    const { baseItemIds } = req.body;
    if (Array.isArray(baseItemIds)) {
      const vistas = new Set(baseItemIds.map((v) => parseInt(v)));
      if (order.items.some((i) => !vistas.has(i.id))) {
        return res.status(409).json({ error: "La cotización cambió mientras la editabas. Revisala de nuevo antes de guardar." });
      }
    }

    const isMayorista = order.customerType === "MAYORISTA";
    const tipoCliente = isMayorista ? "MAYORISTA" : "MINORISTA";
    const actuales    = new Map(order.items.map((i) => [i.id, i]));

    // ── 1. Interpretar lo que mandó el cliente ──
    const cambios = []; // líneas que ya existían: { item, quantity }
    const nuevas  = []; // productos agregados:    { product, quantity, price, currency }
    const vistos  = new Set();

    for (const raw of items) {
      const quantity = parseInt(raw.quantity);
      if (!quantity || quantity < 1) {
        return res.status(400).json({ error: "Las cantidades tienen que ser de 1 unidad o más" });
      }

      if (raw.id) {
        const item = actuales.get(parseInt(raw.id));
        if (!item)             return res.status(400).json({ error: "Una de las líneas ya no existe en la cotización. Recargá la página." });
        if (vistos.has(item.id)) return res.status(400).json({ error: "Hay una línea repetida" });
        vistos.add(item.id);
        cambios.push({ item, quantity });
        continue;
      }

      const productId = parseInt(raw.productId);
      if (!productId) return res.status(400).json({ error: "Falta el producto en una de las líneas nuevas" });
      if (order.items.some((i) => i.productId === productId)) {
        return res.status(400).json({ error: "Ese producto ya está en la cotización: cambiale la cantidad en vez de agregarlo de nuevo" });
      }
      if (nuevas.some((n) => n.product.id === productId)) {
        return res.status(400).json({ error: "Agregaste el mismo producto dos veces" });
      }

      const product = await prisma.product.findUnique({ where: { id: productId } });
      // visibility: un minorista no puede meter en la cotización un producto exclusivo de mayoristas
      // (ni al revés). Es la misma regla con la que se arma el catálogo.
      if (!product || !product.active || (product.visibility !== "AMBOS" && product.visibility !== tipoCliente)) {
        return res.status(400).json({ error: "Ese producto ya no está disponible" });
      }

      nuevas.push({
        product,
        quantity,
        // El precio lo calcula SIEMPRE el servidor, con el precio de lista que le corresponde al
        // cliente. Después el admin lo puede ajustar al revisar la cotización.
        price:    effectiveUnitPrice({ product, variant: null, isMayorista, quantity }),
        currency: effectiveCurrency({ product }),
      });
    }

    const eliminadas = order.items.filter((i) => !vistos.has(i.id));
    if (eliminadas.length === order.items.length && nuevas.length === 0) {
      return res.status(400).json({ error: "La cotización tiene que quedar con al menos un producto. Si no querés ninguno, cancelala." });
    }

    // ── 2. Dónde vive el stock de cada línea ──
    // Mismas reglas que usa el resto del circuito de cotizaciones:
    //   · línea con variante asignada        → el stock está reservado en esa variante
    //   · línea sin variante de un producto CON variantes → nunca se reservó nada (se reserva cuando
    //     el admin asigna la variante al aprobar)
    //   · línea sin variante de un producto SIN variantes → está reservado en el producto
    //   · ítem libre (sin productId)         → no existe en el catálogo, no hay stock
    const productIds = [...new Set([...order.items.map((i) => i.productId), ...nuevas.map((n) => n.product.id)].filter(Boolean))];
    const conVariantes = {};
    for (const pid of productIds) {
      conVariantes[pid] = (await prisma.productVariant.count({ where: { productId: pid, active: true } })) > 0;
    }
    // Nota: si el admin repartió una línea entre VARIAS variantes al aprobar, queda variantId en null
    // y solo el texto en variantLabel, así que no hay forma segura de saber de qué variante devolver:
    // esas líneas no ajustan stock acá y se reacomodan cuando el admin vuelve a aprobar.
    // productId va también en las de variante: con él se ordenan los movimientos (ver el paso 5).
    const reservaDe = (i) => {
      if (!i.productId) return null;
      if (i.variantId)  return { tipo: "variante", id: i.variantId, productId: i.productId };
      if (conVariantes[i.productId]) return null;
      return { tipo: "producto", id: i.productId, productId: i.productId };
    };

    // ── 3. Movimientos de stock (delta > 0 = descontar, delta < 0 = devolver) ──
    const movimientos = new Map(); // "tipo:id" -> { tipo, id, delta }
    const sumar = (ref, delta) => {
      if (!ref || delta === 0) return;
      const key = `${ref.tipo}:${ref.id}`;
      const prev = movimientos.get(key) || { ...ref, delta: 0 };
      prev.delta += delta;
      movimientos.set(key, prev);
    };

    // reservaActiva: si esta cotización tiene stock descontado. Las cotizaciones ya no reservan
    // nada (el stock se descuenta al cobrarlas), así que esto solo es true en las viejas, de antes
    // del cambio: esas sí tienen que seguir ajustando el stock cuando el cliente cambia cantidades.
    const reservaActiva = order.stockDeducted;
    if (reservaActiva) {
      for (const { item, quantity } of cambios) sumar(reservaDe(item), quantity - item.quantity);
      for (const item of eliminadas)            sumar(reservaDe(item), -item.quantity);
      for (const n of nuevas) {
        // Un producto con variantes que agrega el cliente no reserva stock: la variante la elige el
        // admin al aprobar, y ahí se descuenta.
        if (!conVariantes[n.product.id]) sumar({ tipo: "producto", id: n.product.id, productId: n.product.id }, n.quantity);
      }
    }

    // ── 4. Verificar que el stock alcance ──
    // Sin reserva se valida la cantidad TOTAL que queda pedida, no el aumento: la cotización no
    // tiene nada guardado a su nombre, así que lo que importa es que haya unidades para todo lo que
    // pide. (Con reserva se valida solo el aumento, porque lo anterior ya está descontado.)
    if (!reservaActiva) {
      const pedido = new Map(); // "tipo:id" -> { tipo, id, cantidad }
      const pedir = (ref, cantidad) => {
        if (!ref || cantidad <= 0) return;
        const key  = `${ref.tipo}:${ref.id}`;
        const prev = pedido.get(key) || { ...ref, cantidad: 0 };
        prev.cantidad += cantidad;
        pedido.set(key, prev);
      };
      for (const { item, quantity } of cambios) pedir(reservaDe(item), quantity);
      for (const n of nuevas) {
        if (!conVariantes[n.product.id]) pedir({ tipo: "producto", id: n.product.id }, n.quantity);
      }
      for (const req of pedido.values()) {
        if (req.tipo === "variante") {
          const v = await prisma.productVariant.findUnique({ where: { id: req.id }, include: { product: { select: { name: true } } } });
          if (v && !v.stockUnlimited && v.stock < req.cantidad) {
            return res.status(400).json({ error: `No hay stock suficiente de "${v.product?.name || "ese producto"}": quedan ${v.stock} unidades disponibles` });
          }
        } else {
          const prod = await prisma.product.findUnique({ where: { id: req.id } });
          if (prod && !prod.stockUnlimited && prod.stock < req.cantidad) {
            return res.status(400).json({ error: `No hay stock suficiente de "${prod.name}": quedan ${prod.stock} unidades disponibles` });
          }
        }
      }
    }
    for (const mov of movimientos.values()) {
      if (mov.delta <= 0) continue;
      if (mov.tipo === "variante") {
        const v = await prisma.productVariant.findUnique({ where: { id: mov.id }, include: { product: { select: { name: true } } } });
        if (v && !v.stockUnlimited && v.stock < mov.delta) {
          return res.status(400).json({ error: `No hay stock suficiente de "${v.product?.name || "ese producto"}": quedan ${v.stock} unidades disponibles` });
        }
      } else {
        const prod = await prisma.product.findUnique({ where: { id: mov.id } });
        if (prod && !prod.stockUnlimited && prod.stock < mov.delta) {
          return res.status(400).json({ error: `No hay stock suficiente de "${prod.name}": quedan ${prod.stock} unidades disponibles` });
        }
      }
    }

    // ── 5. Aplicar todo junto ──
    // stockService.transaction: el mismo prisma.$transaction, más el aviso de que cambió el stock.
    // Primero se reclama la cotización en UNA operación con condición: sigue siendo editable, sigue con
    // (o sin) stock reservado como se leyó, y nadie la tocó desde que se leyó (updatedAt). Eso toma además
    // el candado de la fila del pedido: otra edición o una cancelación al mismo tiempo espera a que esta
    // termine y después ve que cambió. Antes dos ediciones a la vez aplicaban las dos el mismo movimiento
    // de stock (lo inflaban), y una edición que terminaba después de una cancelación devolvía el stock de
    // nuevo y revivía la cotización cancelada.
    const applied = await stockService.transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: {
          id: orderId, customerId, paymentMethod: "COTIZACION", status: { in: ["PENDING", "QUOTE_APPROVED"] },
          stockDeducted: order.stockDeducted, updatedAt: order.updatedAt,
        },
        data: { customerModifiedAt: new Date(), updatedAt: new Date() },
      });
      if (count !== 1) return false;

      for (const item of eliminadas) {
        await tx.orderItem.delete({ where: { id: item.id } });
      }
      for (const { item, quantity } of cambios) {
        if (quantity !== item.quantity) {
          await tx.orderItem.update({ where: { id: item.id }, data: { quantity } });
        }
      }
      for (const n of nuevas) {
        await tx.orderItem.create({
          data: { orderId, productId: n.product.id, quantity: n.quantity, price: n.price, currency: n.currency },
        });
      }
      // mov.delta > 0 = descontar, < 0 = devolver. Pasa por el servicio de stock con esta misma
      // transacción: no baja de 0, no toca ilimitados, y si al devolver el producto vuelve a tener
      // unidades se republica (salvo que el admin lo haya ocultado a mano, B12); si llega a 0 se
      // despublica. Antes hacía todo eso acá, leyendo y escribiendo el número.
      // Siempre en el mismo orden, y la publicación al final (ver "Orden de los candados" en el servicio).
      const movs = sortUnits([...movimientos.values()]
        .filter((m) => m.delta !== 0)
        .map((m) => ({ ...m, variantId: m.tipo === "variante" ? m.id : null })));
      const touched = new Set();
      for (const mov of movs) {
        const r = await adjustStock({
          ...(mov.tipo === "variante" ? { variantId: mov.id } : { productId: mov.id }),
          delta:      -mov.delta,
          reason:     REASONS.EDICION_PEDIDO,
          ref:        { type: "order", id: orderId },
          actor:      actorOf(req.user),
          note:       "Cotización modificada por el cliente",
          tx,
          visibility: "none",
        });
        if (r.ok) touched.add(r.productId);
      }
      for (const pid of [...touched].sort((a, b) => a - b)) {
        await syncProductVisibility(pid, tx);
      }
      return true;
    });
    if (!applied) {
      return res.status(409).json({ error: "La cotización cambió mientras la editabas. Recargá la página y volvé a intentarlo." });
    }

    for (const pid of productIds) {
      // Antes: catch (_) { /* no bloquear por esto */ } — sin aviso, un producto podía quedar oculto con
      // stock (o publicado sin stock) hasta el próximo cambio de stock. Sigue sin frenar, pero avisa.
      try { await syncProductVisibility(pid); } catch (err) {
        reportError("Stock", `No se pudo publicar u ocultar el producto ${pid} según su stock`, "Revisá si se ve bien en la tienda. " + err.message);
      }
    }

    // ── 6. La cotización vuelve a revisión ──
    // Solo si sigue editable: si mientras tanto se canceló, no se la revive (antes este update sin
    // condición la volvía a dejar en PENDING).
    const totalsData = await recalcOrderTotals(orderId);
    const snapshot   = await buildSnapshot(orderId);
    const { count: reopened } = await prisma.order.updateMany({
      where: { id: orderId, status: { in: ["PENDING", "QUOTE_APPROVED"] } },
      data:  {
        ...totalsData,
        clientSnapshot:     snapshot,
        status:             "PENDING",
        customerModifiedAt: new Date(),
        // seenByAdmin en false: así vuelve a contar en el badge de Cotizaciones del panel.
        seenByAdmin:        false,
      },
    });
    if (reopened !== 1) {
      return res.status(409).json({ error: "La cotización se canceló mientras la editabas. Recargá la página para ver cómo quedó." });
    }
    const updated = await prisma.order.findUnique({
      where:   { id: orderId },
      include: { items: { include: { product: { select: { id: true, name: true, images: true } } } } },
    });

    // Avisar al admin por email (el badge del panel ya se enciende con seenByAdmin)
    sendCotizacionToAdmin({ ...updated, coupon: null }, { modificadaPorCliente: true }).catch(() => {});

    res.json({ ...updated, items: snapshot });
  } catch (err) {
    console.error("updateMyQuoteItems error:", err);
    res.status(500).json({ error: "Error al modificar la cotización" });
  }
}

// GET /api/orders/my-quotes/:id - Cliente: obtener una cotización propia por ID
async function getMyQuoteById(req, res) {
  try {
    const orderId    = parseInt(req.params.id);
    const customerId = req.user.id;

    const order = await prisma.order.findFirst({
      where: { id: orderId, customerId, paymentMethod: "COTIZACION" },
    });

    if (!order) return res.status(404).json({ error: "Cotización no encontrada" });

    // El cliente siempre ve el clientSnapshot (versión publicada por el admin)
    const result = {
      ...order,
      items: Array.isArray(order.clientSnapshot) ? order.clientSnapshot : [],
    };

    res.json(result);
  } catch (err) {
    console.error("getMyQuoteById error:", err);
    res.status(500).json({ error: "Error al obtener la cotización" });
  }
}

// Estados en los que el cliente puede cancelar su cotización: los mismos en los que su pantalla le muestra
// el botón "Cancelar cotización" (QuotationHistory.jsx). Una cotización ya cobrada (APPROVED) la cancela
// la tienda, que es donde se decide también si se devuelve la plata.
const CANCELABLE_BY_CUSTOMER = ["PENDING", "QUOTE_APPROVED", "PAYMENT_REVIEW"];

// POST /api/orders/:id/cancel-by-customer - Cliente: cancela la cotización con motivo
async function cancelByCustomer(req, res) {
  try {
    const orderId     = parseInt(req.params.id);
    const customerId  = req.user.id;
    const { reason }  = req.body;

    // Incluir items para poder devolver el stock reservado
    const order = await prisma.order.findFirst({
      where:   { id: orderId, customerId, paymentMethod: "COTIZACION" },
      include: { items: true },
    });
    if (!order) return res.status(404).json({ error: "Cotización no encontrada" });

    // Antes no se miraba el estado: por la API se podía cancelar una cotización ya pagada y devolver su
    // stock (la pantalla no ofrece el botón, pero la ruta lo aceptaba).
    if (!CANCELABLE_BY_CUSTOMER.includes(order.status)) {
      return res.status(400).json({ error: "Esta cotización ya no se puede cancelar desde acá. Escribinos y la vemos juntos." });
    }

    const ref   = { type: "order", id: order.id };
    const actor = actorOf(req.user);
    const note  = "La canceló el cliente";

    // Cancelar y devolver el stock juntos, y reclamando la cancelación en UNA operación con condición
    // (como el "Abonado" del panel): solo el pedido que la da vuelta devuelve el stock. Antes la decisión
    // salía de la lectura de arriba y la marca se limpiaba al final, así que varios pedidos de
    // cancelación al mismo tiempo devolvían el stock una vez cada uno y lo inflaban.
    const claimed = await stockService.transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: {
          id: orderId, customerId, paymentMethod: "COTIZACION",
          status: { in: CANCELABLE_BY_CUSTOMER }, stockDeducted: order.stockDeducted,
        },
        data: { status: "CANCELLED", cancelReason: reason || null, stockDeducted: false, updatedAt: new Date() },
      });
      if (count !== 1) return false;

      // Devolver el stock SOLO si esta cotización lo tenía descontado. Con el circuito nuevo no lo
      // tiene (una cotización no reserva nada) salvo que se haya cobrado; esto corre sobre todo para las
      // viejas, anteriores al cambio. Antes la condición era "todavía no estaba resuelta" y devolvía
      // siempre al producto padre: a un ítem con variante le sumaba stock que nunca se le había restado,
      // y a un producto con variantes sin asignar le inventaba unidades.
      // Las líneas se leen acá, después del reclamo: si el cliente estaba editando la cotización al mismo
      // tiempo, la edición terminó antes (el reclamo esperó su candado) y se devuelve lo que quedó, no lo
      // que había al principio. En orden, y la publicación al final.
      if (order.stockDeducted) {
        const lines = await tx.orderItem.findMany({ where: { orderId } });
        const touched = new Set();
        for (const item of sortUnits(lines)) {
          if (!item.productId) continue; // ítem libre: no existe en el catálogo
          if (item.variantId) {
            const r = await adjustStock({ variantId: item.variantId, delta: item.quantity, reason: REASONS.CANCELACION, ref, actor, note, tx, visibility: "none" });
            if (r.ok) touched.add(r.productId);
            continue;
          }
          // Sin variante asignada: si el producto tiene variantes, nunca se reservó nada
          const variantCount = await tx.productVariant.count({ where: { productId: item.productId, active: true } });
          if (variantCount > 0) continue;
          // Re-publica si estaba sin stock por esta cotización, salvo que el admin lo haya ocultado a mano
          // (B12, como en el resto de las devoluciones). Antes: active: true siempre.
          const r = await adjustStock({ productId: item.productId, delta: item.quantity, reason: REASONS.CANCELACION, ref, actor, note, tx, visibility: "none" });
          if (r.ok) touched.add(item.productId);
        }
        for (const pid of [...touched].sort((a, b) => a - b)) {
          await syncProductVisibility(pid, tx);
        }
      }
      return true;
    });
    if (!claimed) {
      return res.status(409).json({ error: "La cotización cambió mientras la cancelabas. Recargá la página para ver cómo quedó." });
    }

    // Antes: prisma.order.update({ data: { status: "CANCELLED", ... } }) después de devolver el stock
    const updated = await prisma.order.findUnique({ where: { id: orderId } });

    res.json(updated);
  } catch (err) {
    console.error("cancelByCustomer error:", err);
    res.status(500).json({ error: "Error al cancelar la cotización" });
  }
}

// POST /api/orders/:id/confirm-payment - Cliente MAYORISTA: confirma pago manual (efectivo o transferencia)
// Envía email con datos bancarios (si es transferencia) y notifica al admin
async function confirmCotizacionPayment(req, res) {
  try {
    const orderId    = parseInt(req.params.id);
    const customerId = req.user.id;
    const { paymentMethod } = req.body; // "EFECTIVO" | "TRANSFERENCIA" | "A_CONVENIR"

    // Antes: if (!["EFECTIVO", "TRANSFERENCIA"].includes(paymentMethod))
    // Se suma A_CONVENIR: una cotización con ítems en dólares no se puede cobrar con un monto
    // cerrado (el sistema no convierte monedas), así que el cliente confirma y la tienda coordina.
    if (!["EFECTIVO", "TRANSFERENCIA", "A_CONVENIR"].includes(paymentMethod)) {
      return res.status(400).json({ error: "Método de pago inválido" });
    }

    // Verificar que la orden pertenece al cliente y es una cotización aprobada
    const order = await prisma.order.findFirst({
      where: {
        id:            orderId,
        customerId,
        paymentMethod: "COTIZACION",
        status:        "QUOTE_APPROVED",
      },
      include: {
        items: {
          include: { product: { select: { id: true, name: true, images: true } } },
        },
        // Incluir cupón para mostrarlo en el email
        coupon: { select: { code: true } },
      },
    });
    if (!order) return res.status(404).json({ error: "Cotización no encontrada o no disponible" });

    // GATING SERVER-SIDE: si la cotización tiene ítems en dólares, el único método aceptado es
    // A_CONVENIR. El sistema no convierte monedas, así que no hay un monto único que cobrar:
    // confirmarla como "Efectivo" o "Transferencia" dejaría el pedido en revisión con un total en
    // pesos que ignora la parte en dólares. MercadoPago ya estaba bloqueado en payment.controller
    // (mpPaymentBlockedReason), pero estos dos caminos habían quedado abiertos.
    // El front ya no ofrece las otras opciones, pero el bloqueo tiene que estar acá igual: el
    // endpoint se puede llamar directo.
    const cotizacionTieneUsd = (order.items || []).some((i) => i.currency === "USD");
    if (cotizacionTieneUsd && paymentMethod !== "A_CONVENIR") {
      return res.status(400).json({
        error: "Esta cotización incluye artículos con precio en dólares: el pago se coordina con la tienda.",
      });
    }

    // Actualizar paymentMethod y status en DB.
    // PAYMENT_REVIEW indica que el cliente ya eligió cómo pagar — el admin debe verificar
    // y luego marcarlo como Abonada (APPROVED). Esto hace que aparezca en "Pedidos" del cliente.
    await prisma.order.update({
      where: { id: orderId },
      data:  { paymentMethod, status: "PAYMENT_REVIEW" },
    });

    // El email usa el método elegido (ya coincide con lo guardado en DB)
    const orderForEmail = { ...order, paymentMethod };

    // Enviar email al cliente (con datos bancarios si eligió transferencia)
    sendOrderConfirmationToCustomer(orderForEmail).catch(() => {});
    // Notificar al admin
    sendOrderNotificationToAdmin(orderForEmail).catch(() => {});
    // WhatsApp a la tienda (25/11/2026): el cliente confirmó el pago de su cotización
    notifyNewOrderWhatsapp(orderForEmail);

    res.json({ ok: true });
  } catch (err) {
    console.error("confirmCotizacionPayment error:", err);
    res.status(500).json({ error: "Error al confirmar el pago" });
  }
}

// GET /api/orders/metrics - Métricas: top clientes, top productos vendidos, top productos rentables
async function getMetrics(req, res) {
  try {
    const { dateFrom, dateTo } = req.query;
    const dateFilter = {};
    // Días en hora argentina, igual que Analíticas (ver utils/arDates.js).
    // Antes: new Date(dateFrom) y new Date(dateTo) con setHours(23, 59, 59, 999).
    if (isDay(dateFrom)) dateFilter.gte = arDayStart(dateFrom);
    if (isDay(dateTo))   dateFilter.lte = arDayEnd(dateTo);
    const orderDateWhere = Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {};

    // Traer todos los items de órdenes APPROVED con producto y cliente
    const items = await prisma.orderItem.findMany({
      where: { order: { status: "APPROVED", ...orderDateWhere } },
      include: {
        order: { select: { customerId: true, customerName: true, customerEmail: true, total: true } },
        product: { select: { id: true, name: true, images: true, cost: true } },
      },
    });

    // ── Top 10 clientes que más compraron (por monto total) ──────────────────
    const clientMap = {};
    for (const item of items) {
      const key = item.order.customerId || item.order.customerEmail;
      if (!clientMap[key]) {
        clientMap[key] = {
          name: item.order.customerName,
          email: item.order.customerEmail,
          total: 0,
          orders: new Set(),
        };
      }
      clientMap[key].total += item.price * item.quantity;
      clientMap[key].orders.add(item.orderId);
    }
    const topClients = Object.values(clientMap)
      .map((c) => ({ ...c, orders: c.orders.size }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 10);

    // ── Top 10 productos más vendidos (por cantidad) ─────────────────────────
    const variantCosts = await costosDeVariantes(items);
    const productSalesMap = {};
    for (const item of items) {
      // Si el producto fue borrado (productId null), agrupamos por el snapshot para no fusionar todos
      // los borrados en una sola fila.
      const pid = item.productId ?? ("deleted-" + (item.productName || item.id));
      if (!productSalesMap[pid]) {
        productSalesMap[pid] = {
          id: pid,
          name: item.product?.name || item.productName || "Producto eliminado",
          image: item.product?.images?.[0] || item.productImage || null,
          quantity: 0,
          revenue: 0,
          cost: item.product?.cost || 0,
          profit: 0,
        };
      }
      productSalesMap[pid].quantity += item.quantity;
      productSalesMap[pid].revenue += item.price * item.quantity;
      // Antes: el costo de la ganancia usaba solo item.product?.cost (costo maestro).
      // profit += item.price * item.quantity - (item.product?.cost || 0) * item.quantity;
      // Ahora: usa el costo guardado en la orden (item.cost) y solo cae al del producto si es null.
      // Y si es null, el de la variante antes que el del producto (01/12/2026).
      const unitCost = item.cost ?? (item.variantId ? variantCosts.get(item.variantId) : null) ?? item.product?.cost ?? 0;
      productSalesMap[pid].profit += item.price * item.quantity - unitCost * item.quantity;
    }
    const allProducts = Object.values(productSalesMap);

    const topByQuantity = [...allProducts].sort((a, b) => b.quantity - a.quantity).slice(0, 10);
    const topByProfit   = [...allProducts].sort((a, b) => b.profit  - a.profit ).slice(0, 10);

    res.json({ topClients, topByQuantity, topByProfit });
  } catch (err) {
    console.error("getMetrics error:", err);
    res.status(500).json({ error: "Error al obtener métricas" });
  }
}

// PATCH /api/orders/:id/apply-coupon — Aplicar cupón a una cotización ya creada (cliente MAYORISTA)
// Valida el cupón, actualiza el total de la orden y registra el uso.
async function applyCouponToOrder(req, res) {
  try {
    const orderId = parseInt(req.params.id);
    const { couponCode } = req.body;
    // Antes: el email venía del body (const { couponCode, customerEmail } = req.body). Como se usa
    // para los cupones personales y para el tope de usos por cliente, mandando otro email se podían
    // saltear las dos cosas. Ahora sale de la cuenta con la que está logueado.
    const customerEmail = req.user.email;

    if (!couponCode) {
      return res.status(400).json({ valid: false, error: "Falta el código del cupón" });
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      // items: hacen falta para recalcular el total por moneda al aplicar el cupón (antes alcanzaba
      // con order.total porque todo se trataba como un solo número en pesos).
      include: {
        couponUsage: true,
        items: { select: { productId: true, price: true, quantity: true, currency: true } },
      },
    });
    if (!order) return res.status(404).json({ valid: false, error: "Orden no encontrada" });

    // SEGURIDAD: antes la orden se buscaba solo por número, sin mirar de quién era ni en qué estado
    // estaba. Con eso, cualquier cliente logueado podía aplicarle un cupón a la orden de otro (o a
    // una ya pagada, cambiándole el total) con solo probar números.
    if (order.customerId !== req.user.id) {
      return res.status(404).json({ valid: false, error: "Orden no encontrada" });
    }
    if (order.paymentMethod !== "COTIZACION" || !["PENDING", "QUOTE_APPROVED"].includes(order.status)) {
      return res.status(400).json({ valid: false, error: "Esta orden no admite cupones" });
    }
    if (order.couponId) return res.status(400).json({ valid: false, error: "Esta cotización ya tiene un cupón aplicado" });

    const coupon = await prisma.coupon.findUnique({
      where: { code: couponCode.toUpperCase().trim() },
      include: { customer: { select: { email: true } } },
    });

    if (!coupon || !coupon.active) {
      return res.json({ valid: false, error: "Cupón inválido o inactivo" });
    }
    if (coupon.expiresAt && new Date() > new Date(coupon.expiresAt)) {
      return res.json({ valid: false, error: "El cupón ya venció" });
    }
    // El total de la cotización es el precio acordado por el admin (sin descuentos previos). El envío no
    // cuenta para el mínimo, igual que al comprar desde el checkout.
    if (coupon.minPurchase && order.total - (order.shippingCost || 0) < coupon.minPurchase) {
      return res.json({
        valid: false,
        error: `El cupón requiere una compra mínima de $${coupon.minPurchase.toLocaleString("es-AR")}`,
      });
    }
    if (coupon.customerId && coupon.customer) {
      if (coupon.customer.email.toLowerCase() !== customerEmail.toLowerCase()) {
        return res.json({ valid: false, error: "Este cupón no es válido para tu cuenta" });
      }
    }

    // Verificar límites de uso
    if (coupon.maxUses) {
      const totalUsages = await prisma.couponUsage.count({ where: { couponId: coupon.id } });
      if (totalUsages >= coupon.maxUses) {
        return res.json({ valid: false, error: "El cupón alcanzó su límite de usos" });
      }
    }
    if (coupon.maxUsesPerCustomer) {
      const customerUsages = await prisma.couponUsage.count({
        where: { couponId: coupon.id, customerEmail: customerEmail.toLowerCase() },
      });
      if (customerUsages >= coupon.maxUsesPerCustomer) {
        return res.json({ valid: false, error: "Ya usaste este cupón el máximo de veces permitido" });
      }
    }

    // Calcular descuento y nuevo total
    // COMENTADO: aplicaba el descuento sobre order.total, que ya venía CON el IVA sumado y encima
    // mezclaba pesos y dólares. Descontar sobre un total con IVA equivale a regalarle al cliente
    // también el IVA de la parte descontada.
    // const discount = coupon.discountType === "PERCENTAGE"
    //   ? Math.round((order.total * coupon.discountValue) / 100 * 100) / 100
    //   : Math.min(coupon.discountValue, order.total);
    // const newTotal = Math.max(0, order.total - discount);
    //
    // Ahora se recalcula todo desde los ítems con la misma función que usa createOrder:
    // (subtotal − cupón) + IVA sobre la base ya descontada, y cada moneda por su lado.
    let ivaRatesQuote = null;
    if (order.wantsInvoice) {
      const prods = await prisma.product.findMany({
        // filter(Boolean): los ítems libres (sin producto) van al 21%; antes se mandaba el null en la lista.
        where: { id: { in: [...new Set(order.items.map((i) => i.productId).filter(Boolean))] } },
        select: { id: true, ivaRate: true },
      });
      ivaRatesQuote = Object.fromEntries(prods.map((p) => [p.id, p.ivaRate ?? 21]));
    }
    const totalesQuote = computeOrderTotals({
      items: order.items, coupon, ivaRates: ivaRatesQuote,
      // Si el vendedor ya le había puesto un descuento a mano, se mantiene además del cupón.
      manualDiscount: parseManualDiscount(order.manualDiscountType, order.manualDiscountValue),
      shippingCost: order.shippingCost || 0,
      // La promo por monto que ya tenía la cotización se mantiene (va antes del cupón). Sin esto, aplicar
      // un cupón le sacaba la promo del total.
      promo: order.promoRule || null,
    });
    const discount = totalesQuote.couponDiscountArs;
    const newTotal = totalesQuote.totalArs;

    // Actualizar orden y registrar uso en una transacción
    const [updatedOrder] = await prisma.$transaction([
      prisma.order.update({
        where: { id: orderId },
        data: {
          total: newTotal,
          couponId: coupon.id,
          couponDiscount: discount,
          ...(order.promoRule ? { promoPercent: totalesQuote.promoPercent, promoDiscount: totalesQuote.promoDiscountArs } : {}),
          ...(totalesQuote.hasUsd ? {
            totalUsd:          totalesQuote.totalUsd,
            couponDiscountUsd: totalesQuote.couponDiscountUsd,
            ivaAmountUsd:      totalesQuote.ivaAmountUsd,
          } : {}),
          ...(order.wantsInvoice ? { ivaAmount: totalesQuote.ivaAmountArs } : {}),
        },
      }),
      prisma.couponUsage.create({
        data: { couponId: coupon.id, orderId, customerEmail: customerEmail.toLowerCase() },
      }),
    ]);

    return res.json({
      valid: true,
      discountAmount: discount,
      newTotal: updatedOrder.total,
      coupon: {
        code: coupon.code,
        discountType: coupon.discountType,
        discountValue: coupon.discountValue,
      },
    });
  } catch (err) {
    console.error("applyCouponToOrder error:", err);
    res.status(500).json({ valid: false, error: "Error al aplicar el cupón" });
  }
}

// POST /api/orders/admin/manual — Admin registra una venta manual (presencial/teléfono/etc.)
// A diferencia del checkout público, el admin fija explícitamente el precio de cada item.
// El stock se descuenta igual que en una venta normal.
async function createManualOrder(req, res) {
  try {
    // applyPromo: la casilla "Aplicar promo" del panel. Los clientes que compran por WhatsApp no pasan
    // por el checkout, así que la promo por monto (Black Friday) se la aplica el vendedor desde acá.
    // Antes: ... manualDiscountType, manualDiscountValue, wantsInvoice } = req.body;
    const { customerName, customerEmail, customerPhone, customerId, items, paymentMethod, notes, status, salesChannel, customerType, crearCuenta, cuentaPassword,
            manualDiscountType, manualDiscountValue, wantsInvoice, applyPromo } = req.body;

    // Email es opcional en ventas manuales — solo el nombre es obligatorio
    if (!customerName) {
      return res.status(400).json({ error: "El nombre del cliente es requerido" });
    }
    // saleDate / saleTime (14/12/2026): el día ("YYYY-MM-DD") y la hora ("HH:MM") de la venta, si no es ahora (ver
    // utils/saleDate.js). Antes la venta quedaba siempre con la fecha del momento en que se cargaba.
    const saleDate = saleDateFrom(req.body.saleDate, { time: req.body.saleTime });
    if (saleDate.error) return res.status(400).json({ error: saleDate.error });
    if (!items || items.length === 0) {
      return res.status(400).json({ error: "La venta debe tener al menos un producto" });
    }

    // Antes: validMethods no incluía COTIZACION y cualquier valor desconocido caía en EFECTIVO,
    // así que no había forma de registrar una cotización desde el panel.
    const validMethods = ["MERCADOPAGO", "EFECTIVO", "TRANSFERENCIA", "COTIZACION"];
    const method = validMethods.includes(paymentMethod) ? paymentMethod : "EFECTIVO";
    const esCotizacion = method === "COTIZACION";

    // Una cotización que arma el vendedor nace APROBADA: ya tiene los precios puestos, así que el
    // cliente puede pagarla (o modificarla) apenas la recibe, sin un paso extra de revisión.
    // Una venta manual sigue como antes: Abonada por defecto, o Pendiente si el admin lo eligió.
    const validStatuses = ["PENDING", "APPROVED"];
    const orderStatus = esCotizacion
      ? "QUOTE_APPROVED"
      : (validStatuses.includes(status) ? status : "APPROVED");

    // Verificar stock y armar items con el precio que fijó el admin
    let total = 0;
    const orderItems = [];
    // costUpdates: ítems donde el admin confirmó actualizar el costo maestro en la base
    const costUpdates = [];

    for (const item of items) {
      // ── Ítem LIBRE (producto que no está en la base) ────────────────────────────
      // El admin a veces vende algo puntual que consigue pero no trabaja y no quiere registrar
      // como producto. Estos ítems llegan SIN productId, solo con un nombre escrito a mano.
      // Se guardan en el OrderItem con productId=null + productName (snapshot), aprovechando que
      // el schema ya lo permite (misma columna que usa el "borrado forzado" de un producto con ventas).
      // NO tocan stock ni la tabla de productos, y no admiten variante ni "actualizar costo maestro".
      const isFreeItem = item.productId === undefined || item.productId === null || item.productId === "";
      if (isFreeItem) {
        const freeName = (item.productName || "").trim();
        if (!freeName) {
          return res.status(400).json({ error: "Falta el nombre del producto libre en una de las líneas" });
        }
        const qtyFree   = parseInt(item.quantity);
        const priceFree = parseFloat(item.price);
        if (!qtyFree || qtyFree <= 0 || isNaN(priceFree) || priceFree < 0) {
          return res.status(400).json({ error: `Cantidad o precio inválido para "${freeName}"` });
        }
        const costFreeRaw = item.cost !== undefined && item.cost !== null && item.cost !== "" ? parseFloat(item.cost) : null;
        const costFree    = costFreeRaw != null && !isNaN(costFreeRaw) && costFreeRaw >= 0 ? costFreeRaw : null;

        // Foto opcional del producto libre: URL de Cloudinary devuelta por /admin/manual/upload-image.
        // Se guarda en productImage (la misma columna del snapshot de productos borrados), así todas
        // las vistas la muestran vía hydrateDeletedProducts sin ningún cambio extra.
        const imgFree = typeof item.productImage === "string" && /^https:\/\/res\.cloudinary\.com\//.test(item.productImage)
          ? item.productImage.slice(0, 500)
          : null;

        // listPrice: precio antes del descuento de esta línea (lo manda el panel cuando el vendedor
        // le aplica un % al producto). Solo se guarda si es mayor al precio final.
        const listFree = parseFloat(item.listPrice);
        total += priceFree * qtyFree;
        orderItems.push({
          productId:    null,
          productName:  freeName, // se muestra en todas las vistas vía hydrateDeletedProducts
          productImage: imgFree,
          quantity:     qtyFree,
          price:        priceFree,
          listPrice:    !isNaN(listFree) && listFree > priceFree ? listFree : null,
          cost:         costFree,
          variantId:    null,
          variantLabel: null,
          variantSku:   null,
        });
        continue;
      }

      const product = await prisma.product.findUnique({ where: { id: parseInt(item.productId) } });
      if (!product) {
        return res.status(400).json({ error: `Producto no encontrado: ${item.productId}` });
      }

      const qty = parseInt(item.quantity);
      const price = parseFloat(item.price);

      if (qty <= 0 || isNaN(price) || price < 0) {
        return res.status(400).json({ error: `Cantidad o precio inválido para "${product.name}"` });
      }

      // Variante (opcional): si la venta manual indica variantId, validar que exista, pertenezca
      // al producto y esté activa. El stock se controla y descuenta sobre la VARIANTE, no el padre.
      let selectedVariant = null;
      let variantLabel = null;
      if (item.variantId) {
        selectedVariant = await prisma.productVariant.findUnique({ where: { id: parseInt(item.variantId) } });
        if (!selectedVariant || selectedVariant.productId !== product.id || !selectedVariant.active) {
          return res.status(400).json({ error: `Variante inválida para "${product.name}"` });
        }
        // Label legible desde la combinación (mismo formato que el checkout: "Color: Negro / Talle: M")
        const combo = Array.isArray(selectedVariant.combination) ? selectedVariant.combination : [];
        variantLabel = combo.map((c) => `${c.name}: ${c.value}`).join(" / ") || null;
        if (!selectedVariant.stockUnlimited && selectedVariant.stock < qty) {
          return res.status(400).json({
            error: `Stock insuficiente para "${product.name}" (${variantLabel}). Disponible: ${selectedVariant.stock}`,
          });
        }
      } else if (await prisma.productVariant.count({ where: { productId: product.id, active: true } }) > 0) {
        // Producto con variantes y sin variante: la pantalla lo pide, pero si las variantes todavía no
        // habían cargado (o fallaron) la venta pasaba igual y descontaba del producto padre. Mismo
        // criterio que "Modificar pedido" y el checkout.
        return res.status(400).json({ error: `Elegí la variante de "${product.name}"` });
      } else if (!product.stockUnlimited && product.stock < qty) {
        // Verificar stock del producto (solo si no es ilimitado y no se vende una variante)
        return res.status(400).json({
          error: `Stock insuficiente para "${product.name}". Disponible: ${product.stock}`,
        });
      }

      total += price * qty;

      // Costo del ítem: lo fija el admin en el modal (autocompletado con el costo real del
      // producto/variante). Se guarda en el OrderItem, igual que en "Modificando pedido".
      const itemCost  = item.cost !== undefined && item.cost !== null && item.cost !== "" ? parseFloat(item.cost) : null;
      const validCost = itemCost != null && !isNaN(itemCost) && itemCost >= 0 ? itemCost : null;

      // updateProductCost: el admin confirmó el cartel → además actualizar el costo maestro
      // en la base (de la variante si la venta es de una variante, sino del producto padre).
      if (item.updateProductCost === true && validCost != null) {
        costUpdates.push({
          productId: product.id,
          variantId: selectedVariant ? selectedVariant.id : null,
          cost:      validCost,
        });
      }

      // Antes: orderItems.push({ productId: product.id, quantity: qty, price });
      // Ahora también persiste la variante elegida (id + label + sku) igual que las ventas web.
      const listItem = parseFloat(item.listPrice);
      orderItems.push({
        productId:    product.id,
        quantity:     qty,
        price,
        listPrice:    !isNaN(listItem) && listItem > price ? listItem : null,
        cost:         validCost,
        // currency: faltaba acá también. Una venta manual de un producto en dólares se guardaba
        // como pesos, así que entraba mal en la Caja y en el total del pedido.
        currency:     effectiveCurrency({ product }),
        variantId:    selectedVariant ? selectedVariant.id : null,
        variantLabel,
        variantSku:   selectedVariant?.sku || null,
      });
    }

    // Totales por moneda, con la misma función que el checkout. Los ítems libres (sin productId) van
    // en pesos. La venta manual no lleva cupón.
    //
    // IVA: antes la venta manual nunca lo sumaba. Ahora, igual que el checkout, se suma si la venta es
    // para un MAYORISTA y el vendedor marcó "Agregar IVA (factura)": los precios mayoristas son sin
    // IVA y los minoristas ya lo tienen incluido. Cada producto con su alícuota (21% o 10,5%), sobre
    // la base ya descontada; los ítems libres al 21% (computeOrderTotals usa 21 si no hay alícuota).
    // Antes: computeOrderTotals({ items: orderItems, coupon: null, ivaRates: null, manualDiscount: descuentoManual })
    const applyIva = wantsInvoice === true && customerType === "MAYORISTA";
    let ivaRates = null;
    if (applyIva) {
      const prods = await prisma.product.findMany({
        where:  { id: { in: [...new Set(orderItems.map((i) => i.productId).filter(Boolean))] } },
        select: { id: true, ivaRate: true },
      });
      ivaRates = Object.fromEntries(prods.map((p) => [p.id, p.ivaRate ?? 21]));
    }
    const descuentoManual = parseManualDiscount(manualDiscountType, manualDiscountValue);
    // Promo por monto: solo si el vendedor la tildó. Se elige igual que en el checkout (la vigente para
    // el tipo de cliente de la venta que más da con este total). Si tildó la casilla pero ya no hay
    // ninguna vigente (terminó mientras armaba la venta), se avisa en vez de registrar la venta sin ella.
    let promoManual = null;
    if (applyPromo === true) {
      // Antes: promoManual = await promoForOrder({ ... }); — si fallaba la lectura decía "no llega al monto"
      const pr = await promoOr503(res, { customerType: customerType === "MAYORISTA" ? "MAYORISTA" : "MINORISTA", items: orderItems });
      if (pr.sent) return;
      promoManual = pr.promo;
      if (!promoManual) {
        return res.status(400).json({ error: "La venta no llega al monto de ninguna promo vigente. Destildá \"Aplicar promo\" para registrarla igual." });
      }
    }
    // Antes: const totalesManual = computeOrderTotals({ items: orderItems, coupon: null, ivaRates, manualDiscount: descuentoManual });
    const totalesManual = computeOrderTotals({ items: orderItems, coupon: null, ivaRates, manualDiscount: descuentoManual, promo: promoManual?.rule || null });
    // Antes: `total` era la suma cruda de todas las líneas, mezclando monedas.
    total = totalesManual.totalArs;

    // ── Cliente de la cotización ──────────────────────────────────────────────
    // Una cotización solo se puede ver y pagar online si está vinculada a una cuenta. Por eso, cuando
    // el vendedor la arma para un cliente que no eligió de la lista:
    //   · si el email ya tiene cuenta → se vincula a esa (aunque haya cargado los datos a mano)
    //   · si no tiene y pidió crearla → se crea sin contraseña y se le manda un mail para que la elija
    //     (el login ya rechaza las cuentas sin contraseña, así que nadie puede entrar mientras tanto)
    // Una venta normal sigue como antes: no crea ni vincula nada.
    let customerIdFinal = customerId ? parseInt(customerId) : null;
    let cuentaVinculada = null; // nombre de la cuenta que ya existía con ese email
    let cuentaCreada    = null; // email al que se le mandó el "activá tu cuenta"

    if (esCotizacion && !customerIdFinal && customerEmail && customerEmail.trim()) {
      const existente = await findCustomerByEmail(prisma, customerEmail.trim());
      if (existente) {
        customerIdFinal = existente.id;
        cuentaVinculada = existente.name;
      } else if (crearCuenta) {
        // La contraseña la pone el vendedor en el panel y se la pasa al cliente en el momento
        // (por WhatsApp o en el mostrador). NO se manda por mail: viajaría escrita en texto plano.
        const passPlano = typeof cuentaPassword === "string" ? cuentaPassword.trim() : "";
        if (passPlano && passPlano.length < 6) {
          return res.status(400).json({ error: "La contraseña de la cuenta tiene que tener al menos 6 caracteres" });
        }

        const nuevo = await prisma.customer.create({
          data: {
            name:     customerName,
            email:    customerEmail.trim(),
            phone:    customerPhone || null,
            type:     customerType === "MAYORISTA" ? "MAYORISTA" : "MINORISTA",
            status:   "APPROVED",
            password: passPlano ? await bcrypt.hash(passPlano, 10) : null,
          },
        });
        customerIdFinal = nuevo.id;
        cuentaCreada    = nuevo.email;

        // Sin contraseña (el vendedor dejó el campo vacío): se cae al mismo mecanismo que
        // "olvidé mi contraseña", con 7 días de validez, para que el cliente la elija él.
        if (!passPlano) {
          const token = crypto.randomBytes(32).toString("hex");
          await prisma.customer.update({
            where: { id: nuevo.id },
            data:  { resetToken: token, resetTokenExpiry: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
          });
          const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
          sendPasswordResetEmail(nuevo, `${frontendUrl}/reset-password/${token}`, { cuentaNueva: true }).catch(() => {});
        }
      }
    }

    // Crear la orden y descontar stock en una transacción (si algo falla, no queda ni la venta ni el
    // descuento). stockService.transaction es el mismo prisma.$transaction, más el aviso de que cambió
    // el stock cuando termina bien.
    const stockActor = actorOf(req.user);
    const order = await stockService.transaction(async (tx) => {
      // Candados primero, de todo lo que esta venta toca (costo y stock) y en el orden fijo de siempre:
      // así dos ventas, o una venta y una compra, con los mismos productos no se traban entre sí. Antes
      // el costo se tocaba en el orden en que el admin cargó las líneas.
      await lockUnits(tx, [
        ...costUpdates,
        ...(esCotizacion ? [] : orderItems.filter((i) => i.productId)),
      ]);

      // Actualizar el costo maestro de los productos/variantes que el admin confirmó en el cartel
      for (const cu of costUpdates) {
        if (cu.variantId) {
          await tx.productVariant.update({ where: { id: cu.variantId }, data: { cost: cu.cost } });
        } else {
          await tx.product.update({ where: { id: cu.productId }, data: { cost: cu.cost } });
        }
      }

      // La orden se crea antes de descontar para que cada movimiento del historial lleve su número.
      // Antes se descontaba primero; dentro de la transacción el orden no cambia nada más.
      const created = await tx.order.create({
        data: {
          customerName,
          ...(saleDate.date ? { createdAt: saleDate.date } : {}),
          // customerEmail es opcional en ventas manuales — si viene vacío se guarda como ""
          // (el schema no permite null sin migración, string vacío es equivalente a "sin email")
          customerEmail: customerEmail || "",
          customerPhone: customerPhone || null,
          customerId:    customerIdFinal,
          total,
          status:        orderStatus,
          paymentMethod: method,
          adminNotes:    notes || null,
          // salesChannel: canal de venta ingresado por el admin. Si no viene, se usa "MANUAL" como fallback.
          salesChannel:  salesChannel || "MANUAL",
          // customerType: MINORISTA o MAYORISTA según seleccionó el admin al registrar la venta.
          customerType:  customerType || "MINORISTA",
          // seenByAdmin: la venta manual la carga el propio admin, así que ya está "vista" — no
          // tiene sentido avisarle de algo que acaba de escribir él. Sin esto quedaba en false
          // (el default del schema) y la orden salía con el cartelito "NUEVO", y además sumaba al
          // badge de pendientes del sidebar si se registraba con estado Pendiente.
          seenByAdmin:   true,
          // stockDeducted: la venta manual descuenta el stock acá arriba, en esta misma transacción.
          // Sin esta marca, una venta manual Pendiente que después se pasa a Abonada volvía a
          // descontarlo. Una cotización no descuenta nada, así que queda en false y el stock recién
          // se toca cuando se marca abonada.
          stockDeducted: !esCotizacion,
          // Descuento que el vendedor le puso a toda la venta (aparte del de cada producto)
          manualDiscountType:  descuentoManual?.type  ?? null,
          manualDiscountValue: descuentoManual?.value ?? null,
          manualDiscount:      totalesManual.manualDiscountArs || null,
          ...(totalesManual.hasUsd ? { totalUsd: totalesManual.totalUsd, manualDiscountUsd: totalesManual.manualDiscountUsd || null } : {}),
          // Promo por monto (casilla "Aplicar promo", ver promoManual arriba)
          ...(promoManual ? {
            promoId:       promoManual.id,
            promoRule:     promoManual.rule,
            promoPercent:  totalesManual.promoPercent,
            promoDiscount: totalesManual.promoDiscountArs,
          } : {}),
          // IVA (ver applyIva arriba). wantsInvoice queda guardado: si después se modifica el pedido,
          // recalcOrderTotals vuelve a calcular el IVA con las líneas nuevas.
          wantsInvoice: applyIva,
          ivaAmount:    totalesManual.ivaAmountArs,
          ...(totalesManual.hasUsd ? { ivaAmountUsd: totalesManual.ivaAmountUsd } : {}),
          items: { create: orderItems },
        },
        include: {
          items: { include: { product: { select: { id: true, name: true, images: true } } } },
        },
      });

      // Descontar stock: de la VARIANTE si el ítem tiene variantId, del producto padre si no (con
      // variante NO se toca el stock del producto padre). Ítem libre (productId null): no existe en la
      // base, no hay stock que descontar.
      // Solo para VENTAS. Una cotización es un presupuesto: no reserva nada hasta que se cobra
      // (ahí pasa a APPROVED y el stock lo descuenta updateOrderStatus).
      // Las líneas se descuentan en el mismo orden siempre (por producto y variante): dos ventas a la vez
      // con los mismos productos toman las filas en el mismo orden y no se traban entre sí.
      // Antes, sin variante se hacía un decrement sin piso que podía dejar el stock en negativo si
      // otra venta se llevaba lo último entre la validación de arriba y acá; ahora queda en 0 y el
      // faltante se anota en el historial.
      const lines = (esCotizacion ? [] : orderItems)
        .filter((i) => i.productId)
        .sort((a, b) => (a.productId - b.productId) || ((a.variantId ?? 0) - (b.variantId ?? 0)));
      for (const item of lines) {
        await adjustStock({
          ...(item.variantId ? { variantId: item.variantId } : { productId: item.productId }),
          delta:      -item.quantity,
          reason:     REASONS.VENTA_MANUAL,
          ref:        { type: "order", id: created.id },
          actor:      stockActor,
          tx,
          visibility: "none", // se publica/despublica después, con el resto (ver abajo)
        });
      }

      return created;
    });

    // Sincronizar publicación de los productos afectados (igual que las ventas web):
    // si el producto/variantes quedaron sin stock, se despublica automáticamente.
    // filter(Boolean): descarta los ítems libres (productId null) que no corresponden a ningún producto.
    const affectedIds = [...new Set(orderItems.map((i) => i.productId).filter(Boolean))];
    for (const pid of affectedIds) {
      // Antes: catch (_) { /* no bloquear la venta por esto */ } — sin aviso (ver el de arriba)
      try { await syncProductVisibility(pid); } catch (err) {
        reportError("Stock", `No se pudo publicar u ocultar el producto ${pid} según su stock`, "Revisá si se ve bien en la tienda. " + err.message);
      }
    }

    // Reconstruir el "product" de los ítems libres desde su productName, así la respuesta ya
    // trae nombre para mostrar sin esperar al refetch de la lista (mismas vistas que producto borrado).
    hydrateDeletedProducts(order);

    // ── Cotización: dejarla lista para el cliente ──
    // clientSnapshot es lo único que ve el cliente en "Mis cotizaciones"; sin esto la vería vacía.
    if (esCotizacion) {
      const snapshot = await buildSnapshot(order.id);
      await prisma.order.update({ where: { id: order.id }, data: { clientSnapshot: snapshot } });
      order.clientSnapshot = snapshot;

      // Aviso en la campanita (solo si la cotización está vinculada a una cuenta)
      await createNotification(
        order.customerId,
        order.id,
        "COTIZACION_APROBADA",
        `Te preparamos la cotización #${order.id}. Podés verla y pagarla desde "Mis cotizaciones".`
      ).catch(() => {});

      // Email con el PDF adjunto. No se le avisa al admin: la acaba de crear él mismo.
      if (order.customerEmail) {
        sendCotizacionToCustomer(order, { fromAdmin: true }).catch(() => {});
      }
    }

    // cuentaCreada / cuentaVinculada: para que el panel pueda avisarle al vendedor qué pasó con la
    // cuenta del cliente (no son columnas de la orden, van solo en esta respuesta).
    if (esCotizacion) return res.status(201).json({ ...order, cuentaCreada, cuentaVinculada });

    res.status(201).json(order);
  } catch (err) {
    console.error("createManualOrder error:", err);
    res.status(500).json({ error: "Error al registrar la venta" });
  }
}

// PATCH /api/orders/:id/fields — actualiza paymentMethod, fulfillmentStatus, shippingMethod, shippingCost
// y/o el descuento general del pedido
async function updateOrderFields(req, res) {
  try {
    const { id } = req.params;
    // shippingMethod: antes no estaba incluido → al enviarlo desde el frontend data quedaba vacío → 400
    const { paymentMethod, fulfillmentStatus, shippingMethod, shippingCost, manualDiscountType, manualDiscountValue } = req.body;

    const data = {};

    // Descuento sobre todo el pedido (lo usa el panel de cotizaciones). Mandar value vacío o 0 lo
    // saca. Al aplicarlo hay que recalcular los totales, así que se resuelve al final.
    let recalcularPorDescuento = false;
    if (manualDiscountType !== undefined || manualDiscountValue !== undefined) {
      recalcularPorDescuento = true;
    }

    if (paymentMethod) {
      const validMethods = ["MERCADOPAGO", "EFECTIVO", "TRANSFERENCIA", "COTIZACION", "A_CONVENIR"];
      if (!validMethods.includes(paymentMethod)) {
        return res.status(400).json({ error: "Método de pago inválido" });
      }
      data.paymentMethod = paymentMethod;
    }

    if (fulfillmentStatus) {
      const validFulfillment = ["PENDIENTE", "EN_PREPARACION", "ENVIADO", "ENTREGADO"];
      if (!validFulfillment.includes(fulfillmentStatus)) {
        return res.status(400).json({ error: "Estado de pedido inválido" });
      }
      data.fulfillmentStatus = fulfillmentStatus;
    }

    if (shippingMethod) {
      const validShipping = ["RETIRO", "ENVIO", "CORREO_ARGENTINO", "MOTO"];
      if (!validShipping.includes(shippingMethod)) {
        return res.status(400).json({ error: "Método de entrega inválido" });
      }
      data.shippingMethod = shippingMethod;
    }

    // Costo de envío: lo carga el admin (por ejemplo, el del correo una vez que lo confirma) y se suma al
    // total. Pasar a retiro en el local lo saca.
    let nuevoEnvio;
    if (shippingCost !== undefined) {
      nuevoEnvio = Number(shippingCost);
      if (!Number.isFinite(nuevoEnvio) || nuevoEnvio < 0) {
        return res.status(400).json({ error: "Costo de envío inválido" });
      }
    }
    if (shippingMethod === "RETIRO") nuevoEnvio = 0;
    if (nuevoEnvio !== undefined) data.shippingCost = nuevoEnvio;

    if (Object.keys(data).length === 0 && !recalcularPorDescuento) {
      return res.status(400).json({ error: "No se envió ningún campo para actualizar" });
    }

    // Obtener la orden antes de actualizar para tener customerEmail y shippingMethod
    const existing = await prisma.order.findUnique({ where: { id: parseInt(id) } });

    if (recalcularPorDescuento) {
      const manual = parseManualDiscount(manualDiscountType, manualDiscountValue);
      Object.assign(data, await recalcOrderTotals(parseInt(id), manual, nuevoEnvio));
      // El cliente ve el snapshot: se republica para que el total nuevo le llegue junto con los ítems.
      if (existing?.paymentMethod === "COTIZACION") data.clientSnapshot = await buildSnapshot(parseInt(id));
    } else if (existing && nuevoEnvio !== undefined && nuevoEnvio !== (existing.shippingCost || 0)) {
      // Solo cambia el envío: el total se corrige por la diferencia. Recalcularlo entero leería el cupón y
      // el IVA de hoy y le cambiaría esos montos a un pedido ya cerrado; y el snapshot no se toca para no
      // publicarle al cliente los ítems que el admin todavía está editando.
      data.total = Math.round((existing.total - (existing.shippingCost || 0) + nuevoEnvio) * 100) / 100;
    }

    const order = await prisma.order.update({
      where: { id: parseInt(id) },
      data,
    });

    // Notificar al cliente si cambió el estado logístico (no bloquea la respuesta)
    if (fulfillmentStatus && existing) {
      sendOrderFulfillmentEmail({ ...existing, ...order }, fulfillmentStatus).catch((e) =>
        console.error("[EMAIL] sendOrderFulfillmentEmail falló:", e.message)
      );
      // WhatsApp al cliente (25/11/2026): listo para retirar / despachado. Solo si cambió.
      if (existing.fulfillmentStatus !== fulfillmentStatus) {
        notifyOrderStatusWhatsapp({ ...existing, ...order }, { kind: "fulfillment", status: fulfillmentStatus });
      }
    }

    res.json(order);
  } catch (err) {
    console.error("updateOrderFields error:", err);
    res.status(500).json({ error: "Error al actualizar la orden" });
  }
}

// GET /api/orders/badge-counts — contadores NO leídos para el sidebar del admin
async function getBadgeCounts(req, res) {
  try {
    const [cotizaciones, devoluciones, clientes, solicitudesMayorista, ordenesPendientes] = await Promise.all([
      // Cotizaciones no vistas por el admin (activas, no aprobadas/canceladas)
      prisma.order.count({
        where: { paymentMethod: "COTIZACION", status: { notIn: ["APPROVED", "CANCELLED", "REJECTED"] }, seenByAdmin: false },
      }),
      // Devoluciones PENDIENTES no vistas (las ya resueltas no generan contador)
      prisma.returnRequest.count({ where: { seenByAdmin: false, status: "PENDING" } }),
      // Clientes pendientes no vistos
      prisma.customer.count({ where: { status: "PENDING", seenByAdmin: false } }),
      // Solicitudes mayorista pendientes
      prisma.mayoristaRequest.count({ where: { status: "PENDING" } }),
      // Órdenes minoristas pendientes no vistas (excluye cotizaciones)
      prisma.order.count({
        where: { paymentMethod: { not: "COTIZACION" }, status: "PENDING", seenByAdmin: false },
      }),
    ]);
    // Preguntas, mensajes y reclamos de Mercado Libre sin contestar (09/12/2026): lo último que se miró, en memoria
    // mercadoLibreError: no se pudo consultar (el menú muestra "!" en vez de nada, que parecería "no hay")
    const ml = require("../services/ml/mlInbox").counts();
    res.json({ cotizaciones, devoluciones, clientes, solicitudesMayorista, ordenesPendientes, mercadoLibre: ml.total, mercadoLibreError: ml.unknown });
  } catch (err) {
    console.error("getBadgeCounts error:", err);
    res.status(500).json({ error: "Error al obtener contadores" });
  }
}

// POST /api/orders/:id/modify — Admin: modifica un pedido ya aprobado (post-pago)
// Body: { items: [{ itemId?, productId, quantity, price, variantId?, variantLabel? }] }
// Items con itemId = actualizar/mantener item existente.
// Items sin itemId pero con productId = agregar item nuevo (descuenta stock).
// Items existentes ausentes en la lista = eliminar (devuelve stock).
async function modifyOrder(req, res) {
  try {
    const orderId = parseInt(req.params.id);
    // applyCostToProduct: lo envía el modal del front. Si es true, además de guardar el costo en la
    // orden, se actualiza el costo MAESTRO del producto (para los próximos pedidos) y se congela el
    // costo viejo en las órdenes anteriores para que esas NO cambien.
    // manualDiscountType/Value: descuento sobre TODO el pedido, editable desde el mismo modal.
    // Si no vienen en el body, se deja el que ya tenía la orden.
    // applySupplierToProduct: ídem para el proveedor de la línea (misma respuesta del modal).
    // wantsInvoice: la casilla "Agregar IVA (factura)" del panel (true/false; si no viene, no se toca).
    // applyPromo: la casilla "Aplicar promo" (true/false; si no viene, no se toca). Sacarla siempre se
    // puede; agregarla solo si hay una promo vigente a la que llegue el pedido modificado.
    // Antes: const { items, applyCostToProduct, applySupplierToProduct, manualDiscountType, manualDiscountValue, wantsInvoice } = req.body;
    // saleDate / saleTime (14/12/2026): cambiar el día ("YYYY-MM-DD") y la hora ("HH:MM") de la venta; se validan
    // abajo, con la fecha que ya tiene
    const { items, applyCostToProduct, applySupplierToProduct, manualDiscountType, manualDiscountValue, wantsInvoice, applyPromo } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "La lista de items no puede estar vacía" });
    }

    // "productId:variantId" -> { productId, variantId, cost }: costos que cambiaron, para propagar al
    // producto o a la variante al final (solo si applyCostToProduct).
    const costToPropagate = new Map();
    // "productId:variantId" -> { productId, variantId, supplierId } (solo si applySupplierToProduct).
    const supplierToPropagate = new Map();

    // supplierId de cada línea: undefined = no vino (no se toca); null = "el del producto" (se saca el
    // de la línea); número = ese proveedor. Se valida que exista antes de tocar nada.
    const parseSupplierId = (v) => (v === undefined ? undefined : v === "" || v === null ? null : parseInt(v, 10));
    const requestedSuppliers = [...new Set(items.map((i) => parseSupplierId(i.supplierId)).filter((v) => v != null))];
    if (requestedSuppliers.some((v) => isNaN(v))) {
      return res.status(400).json({ error: "Proveedor inválido" });
    }
    if (requestedSuppliers.length > 0) {
      const found = await prisma.supplier.count({ where: { id: { in: requestedSuppliers } } });
      if (found !== requestedSuppliers.length) {
        return res.status(400).json({ error: "Alguno de los proveedores elegidos ya no existe" });
      }
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        // cost: para saber si el costo de una línea cambió de verdad (ver costoAntes, más abajo)
        items: { include: { product: { select: { id: true, name: true, images: true, cost: true } } } },
      },
    });
    if (!order) return res.status(404).json({ error: "Orden no encontrada" });
    // Antes de tocar nada: el día y la hora nuevos (lo que no venga queda como estaba; null = no cambia)
    const saleDate = saleDateFrom(req.body.saleDate, { time: req.body.saleTime, keepTimeOf: order.createdAt });
    if (saleDate.error) return res.status(400).json({ error: saleDate.error });

    // Costo propio de las variantes de las líneas existentes (null = usa el del producto).
    const lineVariantIds = [...new Set(order.items.map((i) => i.variantId).filter(Boolean))];
    const lineVariantCost = new Map(
      lineVariantIds.length
        ? (await prisma.productVariant.findMany({ where: { id: { in: lineVariantIds } }, select: { id: true, cost: true } }))
            .map((v) => [v.id, v.cost])
        : []
    );
    // Costo que mostraba la línea antes de este cambio: el guardado en la línea, si no el de la
    // variante, si no el del producto (el mismo que el panel pone de entrada en "Costo $").
    const costoAntes = (i) => i.cost ?? (i.variantId ? lineVariantCost.get(i.variantId) : null) ?? i.product?.cost ?? null;

    // ajustaStock: el stock se mueve solo si hay stock descontado a nombre de esta orden (mismo criterio
    // que updateOrderItem, deleteOrderItem y addItemToOrder). Antes "Modificar pedido" lo movía siempre:
    // en un pedido por transferencia sin pagar, sacar un teclado sumaba una unidad que nunca había salido,
    // y lo agregado se descontaba dos veces (ahora y al marcarlo abonado).
    const isApproved  = order.status === "APPROVED";
    const ajustaStock = isApproved || order.stockDeducted;

    // Guardar snapshot original solo en la primera modificación.
    // Formato: { items: [...], total, ivaAmount, couponDiscount } para poder mostrar el total original al cliente.
    const originalSnapshot = order.originalSnapshot
      ? order.originalSnapshot
      : {
          // currency, shippingCost y el nombre/foto de los productos libres faltaban acá (sí estaban en
          // saveOriginalAndMarkModified): "Ver pedido original" mostraba los dólares como pesos, no
          // mostraba el envío aunque el total lo incluía, y los libres salían sin nombre (01/12/2026).
          items: order.items.map((i) => ({
            id:        i.id,
            productId: i.productId,
            name:      i.product?.name || i.productName || "",
            price:     i.price,
            currency:  i.currency,
            quantity:  i.quantity,
            image:     i.product?.images?.[0] || i.productImage || null,
          })),
          total:          order.total,
          ivaAmount:      order.ivaAmount      || 0,
          couponDiscount: order.couponDiscount || 0,
          promoDiscount:  order.promoDiscount  || 0, // descuento por monto del pedido original
          shippingCost:   order.shippingCost   || 0,
        };

    // Separar items entrantes: los que tienen itemId (existentes) vs los nuevos
    const incomingMap = {}; // itemId (int) -> item
    const newItems    = []; // items a agregar
    for (const item of items) {
      if (item.itemId) {
        incomingMap[parseInt(item.itemId)] = item;
      } else {
        newItems.push(item);
      }
    }

    // Determinar items a eliminar (están en DB pero no en la lista entrante)
    const toRemove = order.items.filter((i) => !incomingMap[i.id]);

    // Validar los ítems nuevos ANTES de tocar nada. Antes se validaban al final: un "Stock insuficiente"
    // dejaba el pedido a medio modificar (las líneas sacadas ya borradas, su stock devuelto y el total
    // sin recalcular).
    const preparedNew = [];
    for (const newItem of newItems) {
      const pid = parseInt(newItem.productId);
      const qty = parseInt(newItem.quantity);
      const price = parseFloat(newItem.price);

      if (isNaN(pid) || isNaN(qty) || qty < 1 || isNaN(price) || price < 0) {
        return res.status(400).json({ error: "Datos de item inválidos" });
      }

      const product = await prisma.product.findUnique({ where: { id: pid } });
      if (!product) return res.status(400).json({ error: `Producto ${pid} no encontrado` });

      // Con variante: tiene que ser de este producto, y el stock que cuenta es el suyo (antes se miraba y
      // se descontaba el del producto aunque la línea quedara con la variante).
      let variant = null;
      if (newItem.variantId) {
        variant = await prisma.productVariant.findUnique({ where: { id: parseInt(newItem.variantId) } });
        // Antes no se miraba si estaba activa (la venta a mano y la aprobación de cotizaciones sí).
        if (!variant || variant.productId !== pid || !variant.active) {
          return res.status(400).json({ error: `La variante elegida no es de "${product.name}" o ya no está activa` });
        }
      } else if (await prisma.productVariant.count({ where: { productId: pid, active: true } }) > 0) {
        // Producto con variantes y sin variante elegida: antes se miraba el stock del producto padre
        // (que con variantes es 0) y salía "Stock insuficiente… Disponible: 0" aunque las variantes
        // tuvieran cientos. El panel ahora muestra el selector; esto cubre a quien no lo use.
        return res.status(400).json({ error: `Elegí la variante de "${product.name}"` });
      }
      const stockOf = variant || product;
      if (!stockOf.stockUnlimited && stockOf.stock < qty) {
        return res.status(400).json({ error: `Stock insuficiente para "${product.name}". Disponible: ${stockOf.stock}` });
      }
      preparedNew.push({ newItem, pid, qty, price, product, variant });
    }

    // Datos de los movimientos de stock de esta modificación (historial)
    const stockMove = { orderId, actor: actorOf(req.user), note: "Modificar pedido" };

    // Promo por monto: agregarla también se resuelve ANTES de tocar nada (mismo motivo que los ítems
    // nuevos de arriba). Se mide con las líneas como van a quedar: las que siguen, con su precio nuevo,
    // más las agregadas. Si el pedido ya la tenía, se mantiene con sus escalones (ver recalcOrderTotals).
    let overridePromo;
    if (applyPromo === false && order.promoRule) {
      overridePromo = null;
    } else if (applyPromo === true && !order.promoRule) {
      const lineasFinales = [
        ...order.items.filter((i) => incomingMap[i.id]).map((i) => {
          const inc = incomingMap[i.id];
          const precio = parseFloat(inc.price);
          const cant   = parseInt(inc.quantity);
          // productId: para las promos de algunas categorías o productos (antes no se mandaba)
          return { productId: i.productId, price: isNaN(precio) ? i.price : precio, quantity: isNaN(cant) ? i.quantity : cant, currency: i.currency };
        }),
        ...preparedNew.map((p) => ({ productId: p.pid, price: p.price, quantity: p.qty, currency: effectiveCurrency({ product: p.product }) })),
      ];
      // Antes: overridePromo = await promoForOrder({ ... }); — si fallaba la lectura decía "no llega al monto"
      const pr = await promoOr503(res, { customerType: order.customerType, items: lineasFinales });
      if (pr.sent) return;
      overridePromo = pr.promo;
      if (!overridePromo) {
        return res.status(400).json({ error: "El pedido no llega al monto de ninguna promo vigente. Destildá \"Aplicar promo\" para guardarlo igual." });
      }
    }

    // Devolver stock de los items eliminados
    // (solo si el pedido lo había descontado: antes lo devolvía siempre). Un ítem libre no tiene stock
    // (antes sacarlo del pedido daba error). Se republica solo si no lo ocultó el admin a mano (B12).
    for (const item of toRemove) {
      if (ajustaStock) await moveLineStock(item, item.quantity, stockMove);
      await prisma.orderItem.delete({ where: { id: item.id } });
    }

    // Actualizar items existentes: ajustar qty/precio y stock por la diferencia
    for (const existingItem of order.items) {
      const incoming = incomingMap[existingItem.id];
      if (!incoming) continue; // ya fue eliminado arriba

      const newQty   = parseInt(incoming.quantity);
      const newPrice = incoming.price !== undefined ? parseFloat(incoming.price) : existingItem.price;
      const qtyDiff  = newQty - existingItem.quantity; // positivo = más unidades (descontar stock); negativo = menos (devolver)

      // Antes: if (qtyDiff !== 0) — movía stock aunque el pedido no lo hubiera descontado
      // (ítems libres, productId null: no hay stock que tocar — antes findUnique con id null tiraba error)
      if (ajustaStock && qtyDiff !== 0) {
        await moveLineStock(existingItem, -qtyDiff, stockMove);
      }

      // cost: si viene en el body, se actualiza (vacío → null para volver al fallback del producto)
      const costUpdate = incoming.cost !== undefined
        ? (incoming.cost === "" || incoming.cost === null ? null : parseFloat(incoming.cost))
        : undefined;

      // productImage: foto opcional de un ítem LIBRE (productId null), subida vía
      // /admin/manual/upload-image. Los ítems de catálogo no la aceptan: su foto es la del producto.
      const imgUpdate = !existingItem.productId && typeof incoming.productImage === "string" && /^https:\/\/res\.cloudinary\.com\//.test(incoming.productImage)
        ? incoming.productImage.slice(0, 500)
        : undefined;

      // listPrice: precio antes del descuento de la línea. Si el panel no lo manda, se limpia
      // (significa que esa línea ya no tiene descuento, el precio es el acordado).
      const listRaw  = parseFloat(incoming.listPrice);
      const listNext = !isNaN(listRaw) && listRaw > newPrice ? listRaw : null;

      // supplierId: proveedor de la línea para este pedido (ver OrderItem.supplierId).
      const supplierUpdate = existingItem.productId ? parseSupplierId(incoming.supplierId) : undefined;

      await prisma.orderItem.update({
        where: { id: existingItem.id },
        data:  { quantity: newQty, price: newPrice, listPrice: listNext, ...(costUpdate !== undefined ? { cost: costUpdate } : {}), ...(imgUpdate !== undefined ? { productImage: imgUpdate } : {}), ...(supplierUpdate !== undefined ? { supplierId: supplierUpdate } : {}) },
      });

      // Si el admin confirmó propagar al producto, anotar el costo de esta línea SOLO si cambió.
      // Antes: se anotaba el de todas las líneas con costo, y el panel manda siempre el costo de todas:
      // al cambiar el costo de una, el costo viejo guardado en otra pisaba el costo de su producto.
      // Va a la variante si la línea es de una variante (como la venta a mano), si no al producto.
      if (applyCostToProduct && existingItem.productId && typeof costUpdate === "number" && !isNaN(costUpdate)
          && costUpdate !== costoAntes(existingItem)) {
        costToPropagate.set(`${existingItem.productId}:${existingItem.variantId ?? ""}`, {
          productId: existingItem.productId, variantId: existingItem.variantId ?? null, cost: costUpdate,
        });
      }
      // Ídem proveedor: solo si cambió respecto del que tenía la línea.
      if (applySupplierToProduct && typeof supplierUpdate === "number" && supplierUpdate !== existingItem.supplierId) {
        supplierToPropagate.set(`${existingItem.productId}:${existingItem.variantId ?? ""}`, {
          productId: existingItem.productId, variantId: existingItem.variantId, supplierId: supplierUpdate,
        });
      }
    }

    // Agregar nuevos items (validados arriba) y descontar stock si el pedido ya lo descontó
    for (const { newItem, pid, qty, price, product, variant } of preparedNew) {
      // El servicio de stock lee el número vigente con la fila bloqueada: sacar o cambiar líneas del
      // mismo producto (arriba) ya lo movió. Si llega a 0 se despublica, como antes.
      if (ajustaStock) {
        await moveLineStock({ productId: pid, variantId: variant ? variant.id : null }, -qty, stockMove);
      }

      // cost del ítem para el pedido (vacío → null = usa el costo del producto en la orden de compra)
      const newItemCost = (newItem.cost === "" || newItem.cost === undefined || newItem.cost === null) ? null : parseFloat(newItem.cost);
      // proveedor de la línea (vacío → null = el de la variante o el del producto)
      const newItemSupplier = parseSupplierId(newItem.supplierId) ?? null;
      const newItemVariantId = variant ? variant.id : null;
      if (applySupplierToProduct && newItemSupplier !== null) {
        supplierToPropagate.set(`${pid}:${newItemVariantId ?? ""}`, { productId: pid, variantId: newItemVariantId, supplierId: newItemSupplier });
      }

      await prisma.orderItem.create({
        data: {
          order:        { connect: { id: orderId } },
          product:      { connect: { id: pid } },
          quantity:     qty,
          price:        price,
          listPrice:    (() => { const l = parseFloat(newItem.listPrice); return !isNaN(l) && l > price ? l : null; })(),
          cost:         newItemCost,
          ...(newItemSupplier !== null ? { supplier: { connect: { id: newItemSupplier } } } : {}),
          // currency: faltaba. Sin esto la línea tomaba el default del schema (ARS), así que
          // agregar un producto en dólares desde "Modificar pedido" lo guardaba como si fuera en
          // pesos — y ahora que los totales se calculan por moneda, esa línea se sumaba a los pesos.
          currency:     effectiveCurrency({ product }),
          variantId:    newItemVariantId,
          // La etiqueta se arma acá, con el mismo formato que la tienda y la venta a mano
          // ("Color: Negro / Largo: 1m"). Antes: newItem.variantLabel, el texto que mandara el navegador.
          variantLabel: variant
            ? ((Array.isArray(variant.combination) ? variant.combination : []).map((c) => `${c.name}: ${c.value}`).join(" / ") || null)
            : null,
          // SKU de la variante al momento de agregarla (como addItemToOrder): el detalle lo muestra.
          variantSku:   variant ? (variant.sku || null) : null,
        },
      });

      // Propagar si corresponde (mismo criterio que los items existentes): solo si el costo escrito es
      // distinto del que trae el catálogo, y a la variante si la línea es de una variante.
      // Antes: costToPropagate.set(pid, newItemCost) — el costo de una variante pisaba el del padre.
      const catalogCost = (variant ? variant.cost : null) ?? product.cost ?? null;
      if (applyCostToProduct && newItemCost !== null && !isNaN(newItemCost) && newItemCost !== catalogCost) {
        costToPropagate.set(`${pid}:${newItemVariantId ?? ""}`, { productId: pid, variantId: newItemVariantId, cost: newItemCost });
      }
    }

    // ── Propagar el costo al PRODUCTO (solo si el admin lo confirmó en el modal) ──
    // Para cada producto cuyo costo cambió en este pedido y se eligió "Sí, actualizar el producto":
    //  1. Congelamos el costo VIEJO en las órdenes ANTERIORES (items de ese producto con cost null,
    //     de OTRAS órdenes) para que NO cambien al mover el costo maestro.
    //  2. Actualizamos el costo maestro del producto → lo heredan los PRÓXIMOS pedidos.
    // Va a donde está el costo que hoy usa esa línea, como el proveedor (más abajo): si la variante tiene
    // costo propio, a la VARIANTE, congelando solo en las líneas de esa variante; si usa el del producto
    // (o ya no existe), al PRODUCTO, como dice el cartel. Antes iba siempre al producto y se congelaba en
    // las líneas de todas sus variantes, aunque las que tienen costo propio no lo usaban (01/12/2026).
    for (const { productId: pid, variantId, cost: newCost } of costToPropagate.values()) {
      const prod = await prisma.product.findUnique({ where: { id: pid }, select: { cost: true } });
      if (!prod) continue;

      const variant = variantId
        ? await prisma.productVariant.findUnique({ where: { id: variantId }, select: { cost: true } })
        : null;
      if (variant && variant.cost != null) {
        if (variant.cost === newCost) continue; // no hubo cambio real de costo
        // Lo que mostraban las líneas de esta variante sin costo guardado
        const oldCost = variant.cost;
        await prisma.orderItem.updateMany({
          where: { variantId, cost: null, orderId: { not: orderId } },
          data:  { cost: oldCost ?? 0 },
        });
        await prisma.productVariant.update({ where: { id: variantId }, data: { cost: newCost } });
        continue;
      }

      const oldCost = prod.cost;
      if (oldCost === newCost) continue; // no hubo cambio real de costo

      // Congelar el costo efectivo viejo en las órdenes anteriores (oldCost; si era null, 0 = lo que
      // mostraban), solo en las líneas que usaban el costo del producto: sin variante, o de una
      // variante sin costo propio.
      const conCostoPropio = (await prisma.productVariant.findMany({
        where: { productId: pid, cost: { not: null } }, select: { id: true },
      })).map((v) => v.id);
      await prisma.orderItem.updateMany({
        where: {
          productId: pid, cost: null, orderId: { not: orderId },
          ...(conCostoPropio.length ? { OR: [{ variantId: null }, { variantId: { notIn: conCostoPropio } }] } : {}),
        },
        data:  { cost: oldCost ?? 0 },
      });

      // Actualizar el costo maestro del producto (lo usarán los próximos pedidos)
      await prisma.product.update({ where: { id: pid }, data: { cost: newCost } });
    }

    // ── Propagar el proveedor al PRODUCTO (solo si el admin lo confirmó en el modal) ──
    // Va a donde está el proveedor que hoy usa esa línea: si la variante tiene uno propio, a la
    // variante; si no, al producto. A diferencia del costo, NO se congela en los pedidos anteriores:
    // un pedido abierto que todavía no se compró conviene que tome el proveedor nuevo, y los que
    // ya se compraron no vuelven a necesitar la orden de compra.
    for (const { productId, variantId, supplierId } of supplierToPropagate.values()) {
      if (!productId) continue;
      const variant = variantId
        ? await prisma.productVariant.findUnique({ where: { id: variantId }, select: { id: true, supplierId: true } })
        : null;
      if (variant?.supplierId) {
        await prisma.productVariant.update({ where: { id: variant.id }, data: { supplierId } });
      } else {
        await prisma.product.update({ where: { id: productId }, data: { supplierId } });
      }
    }

    // Recalcular total: subtotal de items + IVA (si aplica) - descuento cupón
    // COMENTADO: tres problemas. (1) Sumaba pesos y dólares en un mismo número. (2) Calculaba el
    // IVA sobre el precio de lista y recién después restaba el cupón, así que el descuento se
    // llevaba puesto el IVA de la parte descontada. (3) Reusaba el couponDiscount VIEJO aunque los
    // ítems (y por lo tanto el subtotal) hubieran cambiado, así que un cupón de porcentaje quedaba
    // congelado en el monto del pedido original.
    // const allItems = await prisma.orderItem.findMany({ where: { orderId } });
    // const newSubtotal = allItems.reduce((sum, i) => sum + i.price * i.quantity, 0);
    // let newIvaAmount = 0;
    // if (order.wantsInvoice) {
    //   for (const item of allItems) {
    //     const p = await prisma.product.findUnique({ where: { id: item.productId }, select: { ivaRate: true } });
    //     const rate = ((p?.ivaRate ?? 21) / 100);
    //     newIvaAmount += Math.round(item.price * item.quantity * rate * 100) / 100;
    //   }
    //   newIvaAmount = Math.round(newIvaAmount * 100) / 100;
    // }
    // const newTotal = Math.max(0, Math.round((newSubtotal - (order.couponDiscount || 0) + newIvaAmount) * 100) / 100);
    //
    // Ahora lo hace el mismo helper que el resto de las ediciones, con el cupón recalculado sobre
    // el subtotal nuevo y el IVA sobre la base ya descontada.
    // Si el panel mandó el descuento general (aunque sea 0 para sacarlo), se usa ese; si no vino,
    // se mantiene el que la orden ya tenía.
    const overrideManual = manualDiscountType !== undefined || manualDiscountValue !== undefined
      ? parseManualDiscount(manualDiscountType, manualDiscountValue)
      : undefined;
    // IVA: como en el checkout y la venta a mano, solo para un pedido MAYORISTA (sus precios son sin
    // IVA). Si el panel no lo manda, queda como estaba.
    const overrideInvoice = typeof wantsInvoice === "boolean"
      ? (wantsInvoice && order.customerType === "MAYORISTA")
      : undefined;
    // Antes: const totalsData = await recalcOrderTotals(orderId, overrideManual, undefined, overrideInvoice);
    const totalsData = await recalcOrderTotals(orderId, overrideManual, undefined, overrideInvoice, overridePromo);

    const updated = await prisma.order.update({
      where: { id: orderId },
      data: {
        ...totalsData,
        ...(saleDate.date ? { createdAt: saleDate.date } : {}),
        // "Pedido modificado" (con el total original para el cliente) solo en pedidos ya aprobados, como
        // addItemToOrder: un pedido sin pagar todavía se está armando. Antes se marcaba siempre.
        ...(isApproved ? {
          isModified:       true,
          originalSnapshot: order.originalSnapshot ? undefined : originalSnapshot, // solo setear la primera vez
        } : {}),
      },
      // Antes: items con product { id, name, images } nada más. El detalle reemplaza el pedido con
      // esta respuesta, y sin costo/proveedor/ubicación la orden de compra y el "Ordenar por
      // proveedor" quedaban vacíos hasta recargar. Ahora va lo mismo que getOrder.
      include: {
        items: {
          include: {
            product:  { select: { id: true, name: true, sku: true, images: true, module: true, shelf: true, cost: true, currency: true, ivaRate: true, supplier: { select: SUPPLIER_SELECT } } },
            supplier: { select: SUPPLIER_SELECT },
          },
          orderBy: { id: "asc" },
        },
        coupon: { select: { code: true, discountType: true, discountValue: true } },
      },
    });

    await attachVariantDetails(updated);
    hydrateDeletedProducts(updated); // mostrar snapshot si algún producto fue borrado
    res.json(updated);
  } catch (err) {
    console.error("modifyOrder error:", err);
    res.status(500).json({ error: "Error al modificar el pedido" });
  }
}

// PATCH /api/orders/:id/seen — marcar cotización como vista por el admin
async function markOrderSeen(req, res) {
  try {
    await prisma.order.update({ where: { id: parseInt(req.params.id) }, data: { seenByAdmin: true } });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "Error al marcar como visto" }); }
}

// POST /api/orders/admin/manual/upload-image — foto opcional de un producto libre (venta manual).
// Sube la imagen a Cloudinary y devuelve la URL; el front la manda después en item.productImage.
async function uploadManualItemImage(req, res) {
  try {
    if (!req.file) return res.status(400).json({ error: "Falta la imagen" });
    const r = await uploadBuffer(req.file.buffer, "ecommerce/manual-items");
    res.json({ url: r.secure_url });
  } catch (err) {
    console.error("uploadManualItemImage error:", err);
    res.status(500).json({ error: "No se pudo subir la imagen" });
  }
}

module.exports = {
  uploadManualItemImage,
  getOrders, getOrder, createOrder, updateOrderStatus, updateOrderFields, getStats, getStatsUsd, getMetrics, deleteOrder,
  getMyOrders, getMyOrderById, getMyCotizaciones, getMyQuoteById, updateMyQuoteItems,
  updateOrderItem, updateOrderItemSupplier, deleteOrderItem, addItemToOrder, modifyOrder,
  publishCotizacion, approveCotizacion, cancelByCustomer, confirmCotizacionPayment,
  applyCouponToOrder, createManualOrder, getBadgeCounts, markOrderSeen,
  // buildSnapshot se exporta para scripts/republicar-snapshots-cotizaciones.js, que arregla las
  // cotizaciones viejas: así reconstruye el snapshot con la MISMA función que usa el circuito real
  // en vez de una copia que puede quedar desactualizada.
  buildSnapshot,
  // COMENTADO: estas dos líneas eran duplicados que sobreescribían las entradas correctas de arriba.
  // "modifyOrder" duplicado es un no-op pero confuso; "addItemToOrder: modifyOrder" era incorrecto
  // porque exportaba la función modifyOrder bajo el nombre addItemToOrder, borrando la función real.
  // modifyOrder,
  // addItemToOrder: modifyOrder,
};
