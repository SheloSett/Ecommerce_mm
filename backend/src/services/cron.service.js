const cron = require("node-cron");
const crypto = require("crypto");
// Antes: { sendMayoristaRestockEmail, sendMinoristaRecommendationEmail } (sendErrorAlert: el vigilante de WhatsApp)
const { sendMayoristaRestockEmail, sendMinoristaRecommendationEmail, sendErrorAlert } = require("./email.service");
const { whatsappWatchdog, whatsappConfigured, getWhatsappSettings, restockText } = require("./whatsapp.service");
const { pruneMessages } = require("./messageLog.service");
const { syncOffers } = require("./offers.service");
// queueWhatsappMessages: el restock también por WhatsApp (25/11/2026)
const { runEmailJobs, unsubscribeUrls, queueWhatsappMessages } = require("./broadcast.service");
const { runAbandonedCartReminders } = require("./cartReminder.service");

const prisma = require("../lib/prisma"); // cliente único (ver lib/prisma.js)

// Filtro Prisma para "productos disponibles" (antes definido acá; ahora compartido con los avisos
// de campañas por email).
const { AVAILABLE_STOCK_FILTER } = require("../utils/stockFilter");

// Días de espera entre emails de restock según cuántos ya se enviaron desde el último pedido
const RESTOCK_INTERVALS = { 0: 20, 1: 5, 2: 7 }; // count >= 3 → 14 días

function getRestockInterval(count) {
  return RESTOCK_INTERVALS[count] ?? 14;
}

// HMAC determinístico del ID del cliente — no necesita guardarse en DB
function buildUnsubscribeToken(customerId) {
  return crypto
    .createHmac("sha256", process.env.JWT_SECRET)
    .update(`unsubscribe-restock-${customerId}`)
    .digest("hex");
}

// Leer configuración de campañas de email desde la DB
async function getEmailCampaignSettings() {
  const keys = [
    "emailMinoristaFrequencyDays",
    "emailMinoristaHour",
    "emailMinoristaProductCount",
    "emailMinoristaFeaturedProducts",
  ];
  const rows = await prisma.siteConfig.findMany({ where: { key: { in: keys } } });
  const map = {};
  rows.forEach((r) => (map[r.key] = r.value));

  let featuredProductIds = [];
  try {
    const raw = JSON.parse(map.emailMinoristaFeaturedProducts || "[]");
    // Soporta formato [{id, name, images}] (nuevo) y [id, id] (legado)
    featuredProductIds = raw.map((item) => (typeof item === "object" ? item.id : item));
  } catch {}

  return {
    frequencyDays:      parseInt(map.emailMinoristaFrequencyDays)  || 7,
    hour:               parseInt(map.emailMinoristaHour)            || 9,
    productCount:       parseInt(map.emailMinoristaProductCount)    || 4,
    featuredProductIds: Array.isArray(featuredProductIds) ? featuredProductIds : [],
  };
}

// ---------------------------------------------------------------------------
// JOB 1: Recordatorios de restock para MAYORISTAS
// Corre diariamente a las 12:00 UTC (09:00 Argentina UTC-3)
// ---------------------------------------------------------------------------
async function runMayoristaRestock() {
  console.log("[CRON] runMayoristaRestock iniciado");
  // WhatsApp (pedido de la clienta, 25/11/2026: "carritos abandonados... restock"): a quienes les sale el
  // email, el mismo recordatorio por la cola lenta de WhatsApp (de a uno, con tope por día).
  const wa = whatsappConfigured() ? await getWhatsappSettings().catch(() => null) : null;
  const waMessages = [];
  try {
    const customers = await prisma.customer.findMany({
      where: { type: "MAYORISTA", status: "APPROVED", unsubscribeRestock: false },
      include: {
        orders: {
          where: { status: "APPROVED" },
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
    });

    for (const customer of customers) {
      const lastOrder = customer.orders[0];
      if (!lastOrder) continue;

      const now = new Date();
      const count = customer.restockEmailCount;
      const sentAt = customer.restockEmailSentAt;

      let shouldSend = false;

      if (count === 0) {
        const daysSinceOrder = (now - lastOrder.createdAt) / 86400000;
        shouldSend = daysSinceOrder >= 20;
      } else {
        // Si hubo un nuevo pedido aprobado después del último email → resetear y saltar
        if (lastOrder.createdAt > sentAt) {
          await prisma.customer.update({
            where: { id: customer.id },
            data: { restockEmailCount: 0, restockEmailSentAt: null },
          });
          continue;
        }
        const interval = getRestockInterval(count);
        const daysSinceEmail = (now - sentAt) / 86400000;
        shouldSend = daysSinceEmail >= interval;
      }

      if (!shouldSend) continue;

      const token = buildUnsubscribeToken(customer.id);
      const unsubscribeUrl = `${process.env.FRONTEND_URL}/unsubscribe/restock?token=${token}&id=${customer.id}`;

      // Antes: el error se tragaba y el contador avanzaba igual: con el SMTP caído (o sin configurar) la
      // secuencia de recordatorios seguía sin que el cliente recibiera nada (01/12/2026). Ahora, si no
      // salió y tampoco va por WhatsApp, no se cuenta y se reintenta en la próxima pasada (como
      // cartReminder.service).
      const emailOk = await sendMayoristaRestockEmail(customer, unsubscribeUrl).catch((e) => {
        console.error(`[CRON] Error enviando restock email a customer ${customer.id}:`, e.message);
        return false;
      });
      if (!emailOk && !(wa?.restock && customer.phone)) continue;

      await prisma.customer.update({
        where: { id: customer.id },
        data: { restockEmailCount: count + 1, restockEmailSentAt: now },
      });

      console.log(`[CRON] Restock #${count + 1} a ${customer.email}${emailOk ? "" : " (solo WhatsApp: el email no salió)"}`);

      if (wa?.restock && customer.phone) {
        waMessages.push({
          customer,
          text: restockText(customer, { frontendUrl: process.env.FRONTEND_URL || "http://localhost:3000", unsubscribeUrl, storePhone: wa.storePhone }),
        });
      }
    }
  } catch (err) {
    console.error("[CRON] Error en runMayoristaRestock:", err.message);
  }
  // SELECTED: ya filtrados por su propia baja (unsubscribeRestock), no por la de promociones
  if (waMessages.length) await queueWhatsappMessages("Restock mayoristas", waMessages, { audience: "SELECTED" });
}

// ---------------------------------------------------------------------------
// JOB 2: Recomendaciones para MINORISTAS
// Corre cada hora — la lógica interna verifica si corresponde enviar según
// la hora configurada y la frecuencia en días.
// ---------------------------------------------------------------------------
async function runMinoristaRecommendations() {
  const settings = await getEmailCampaignSettings();
  const { frequencyDays, hour, productCount, featuredProductIds } = settings;

  // Verificar si la hora actual en Argentina coincide con la hora configurada
  const currentArHour = (new Date().getUTCHours() - 3 + 24) % 24;
  if (currentArHour !== hour) return;

  console.log("[CRON] runMinoristaRecommendations iniciado");
  try {
    const minIntervalMs = (frequencyDays - 0.5) * 24 * 60 * 60 * 1000; // margen de medio día

    const customers = await prisma.customer.findMany({
      // unsubscribeMarketing: los que se dieron de baja de las promociones (antes no había forma)
      where: { type: "MINORISTA", status: "APPROVED", unsubscribeMarketing: false },
      include: {
        orders: {
          where: { status: "APPROVED" },
          orderBy: { createdAt: "desc" },
          take: 1,
          include: {
            items: {
              // Product usa relación M2M `categories`, no `categoryId` directo
              include: { product: { select: { id: true, categories: { select: { id: true } } } } },
            },
          },
        },
      },
    });

    // Cargar productos destacados configurados por el admin (una sola vez)
    // Filtramos por stock disponible — si un destacado se quedó sin stock, no se envía
    let adminFeaturedProducts = [];
    if (featuredProductIds.length > 0) {
      adminFeaturedProducts = await prisma.product.findMany({
        where: { active: true, id: { in: featuredProductIds }, ...AVAILABLE_STOCK_FILTER },
      });
    }

    for (const customer of customers) {
      const lastOrder = customer.orders[0];
      if (!lastOrder) continue;

      // Evitar envíos duplicados si el container se reinicia el mismo día
      if (
        customer.lastRecommendationEmail &&
        new Date() - customer.lastRecommendationEmail < minIntervalMs
      ) continue;

      // Aplanar las categorías de todos los productos del pedido (M2M → cada producto puede tener varias)
      const categoryIds = [
        ...new Set(
          lastOrder.items
            .flatMap((i) => i.product?.categories?.map((c) => c.id) || [])
            .filter(Boolean)
        ),
      ];
      const purchasedProductIds = lastOrder.items.map((i) => i.product?.id).filter(Boolean);

      // Productos de la misma categoría del último pedido (filtro M2M con `some`)
      // Solo productos con stock disponible — no recomendar nada que el cliente no pueda comprar
      const categoryProducts = await prisma.product.findMany({
        where: {
          active: true,
          categories: { some: { id: { in: categoryIds } } },
          id: { notIn: purchasedProductIds },
          ...AVAILABLE_STOCK_FILTER,
        },
        take: productCount,
        orderBy: { createdAt: "desc" },
      });

      // Combinar: destacados del admin primero, luego los de la categoría, sin duplicados
      const seen = new Set();
      const products = [];
      for (const p of [...adminFeaturedProducts, ...categoryProducts]) {
        if (!seen.has(p.id) && products.length < productCount) {
          seen.add(p.id);
          products.push(p);
        }
      }

      // Completar con otros productos activos y con stock si no alcanza el cupo
      if (products.length < productCount) {
        const extra = await prisma.product.findMany({
          where: {
            active: true,
            id: { notIn: [...purchasedProductIds, ...Array.from(seen)] },
            ...AVAILABLE_STOCK_FILTER,
          },
          take: productCount - products.length,
          orderBy: { createdAt: "desc" },
        });
        products.push(...extra);
      }

      if (products.length === 0) continue;

      // Antes: el error se tragaba y se guardaba lastRecommendationEmail igual (01/12/2026). Ahora, si no
      // salió, no se marca y se reintenta en la próxima pasada.
      const recOk = await sendMinoristaRecommendationEmail(customer, products, unsubscribeUrls(customer.id).page).catch((e) => {
        console.error(`[CRON] Error enviando recomendaciones a customer ${customer.id}:`, e.message);
        return false;
      });
      if (!recOk) continue;

      await prisma.customer.update({
        where: { id: customer.id },
        data: { lastRecommendationEmail: new Date() },
      });

      console.log(`[CRON] Recomendaciones enviadas a ${customer.email} (${products.length} productos)`);
    }
  } catch (err) {
    console.error("[CRON] Error en runMinoristaRecommendations:", err.message);
  }
}

// ---------------------------------------------------------------------------
// Inicializar los cron jobs
// ---------------------------------------------------------------------------
function startCronJobs() {
  // Mayoristas: diario a las 12:00 UTC (09:00 Argentina)
  cron.schedule("0 12 * * *", runMayoristaRestock);

  // Minoristas: cada hora — la función interna verifica si coincide la hora configurada
  cron.schedule("0 * * * *", runMinoristaRecommendations);

  // Campañas de oferta: cada minuto. Prende las que entran en vigencia, apaga las que vencieron y
  // re-aplica las activas (idempotente — solo escribe si hay diferencia real), lo que hace entrar a
  // las variantes creadas o los precios base editados mientras la campaña corría.
  cron.schedule("* * * * *", syncOffers);

  // Emails masivos (Admin → Emails): avisos de campañas que empezaron + una tanda de la cola,
  // respetando el tope diario. Ver services/broadcast.service.js.
  cron.schedule("* * * * *", runEmailJobs);

  // Recordatorio de carrito abandonado (M5): cada hora, a los 30 minutos. No hace nada mientras esté
  // apagado en Admin → Emails → Automatizaciones. Ver services/cartReminder.service.js.
  cron.schedule("30 * * * *", () => {
    runAbandonedCartReminders().catch((err) => console.error("[CRON] Error en recordatorios de carrito:", err.message));
  });
  // El costo de cada pedido abonado queda guardado en sus líneas (ver services/orderCost.service.js).
  const orderCost = require("./orderCost.service");
  cron.schedule("* * * * *", () => {
    orderCost.freezeApprovedCosts().then((n) => { if (n) console.log(`[CRON] Costo guardado en ${n} línea(s) de pedidos abonados`); })
      .catch((err) => console.error("[CRON] Error al guardar el costo de los pedidos:", err.message));
  });
  // Mercado Libre (stock compartido): cada minuto, lo marcado, los reintentos y un barrido de unos pocos
  // pozos. No hace nada sin ML_SYNC_ENABLED=1, sin cuenta conectada o en modo APAGADO. Todos los días a
  // las 07:30 UTC (04:30 Argentina) trae las publicaciones nuevas y limpia la bitácora vieja.
  // Ver services/ml/mlWorker.js.
  const mlWorker = require("./ml/mlWorker");
  cron.schedule("* * * * *", () => {
    mlWorker.tick().catch((err) => console.error("[CRON] Error en Mercado Libre:", err.message));
    // Ventas de Mercado Libre en el panel: cada 10 minutos o apenas llega un aviso (services/ml/mlSales.js)
    // Surtidos: a Mercado Libre, la suma de las variantes de la página (services/ml/mlAssorted.js)
    require("./ml/mlAssorted").tick().catch((err) => console.error("[CRON] Error en los surtidos de Mercado Libre:", err.message));
    require("./ml/mlSales").tick().catch((err) => console.error("[CRON] Error en las ventas de Mercado Libre:", err.message));
    // Preguntas, mensajes y reclamos: cada 2 minutos o apenas llega un aviso (services/ml/mlInbox.js)
    require("./ml/mlInbox").tick().catch((err) => console.error("[CRON] Error en las preguntas y mensajes de Mercado Libre:", err.message));
  });
  // Se terminó lo del depósito de un producto que se consigue del proveedor: WhatsApp a la tienda
  // (services/depotAlert.service.js). No depende de Mercado Libre.
  cron.schedule("* * * * *", () => {
    require("./depotAlert.service").tick().catch((err) => console.error("[CRON] Error en el aviso del stock del depósito:", err.message));
  });
  cron.schedule("30 7 * * *", async () => {
    try {
      await mlWorker.cleanup();
      const { mlConfig } = require("./ml/mlConfig");
      if (mlConfig().enabled) await require("./ml/mlListings").refreshListings();
    } catch (err) {
      console.error("[CRON] Error en el mantenimiento de Mercado Libre:", err.message);
    }
  });

  // Historial de mensajes (26/11/2026): una vez por día se borra lo de más de 180 días
  cron.schedule("15 7 * * *", () => {
    pruneMessages().catch((err) => console.error("[CRON] Error limpiando el historial de mensajes:", err.message));
  });

  // WhatsApp de avisos (25/11/2026): cada 10 minutos mira si la eSIM sigue conectada; si no, reinicia la
  // sesión y, si no vuelve, manda un email. Sin Evolution configurado no hace nada. Ver whatsapp.service.js.
  cron.schedule("*/10 * * * *", () => {
    whatsappWatchdog({ sendAlert: (s, t) => sendErrorAlert(s, t).catch(() => {}) })
      .catch((err) => console.error("[CRON] Error en el vigilante de WhatsApp:", err.message));
  });

  // Una pasada al arrancar: si el contenedor estuvo caído justo cuando una campaña tenía que
  // empezar o terminar, se corrige de entrada en vez de esperar al próximo minuto.
  syncOffers();

  console.log("✅ Cron jobs iniciados (restock mayoristas + recomendaciones minoristas + campañas de oferta + emails masivos + carritos abandonados + Mercado Libre)");
}

// ---------------------------------------------------------------------------
// VERSIONES "FORCE" PARA TESTING — bypassean checks de tiempo/hora.
// Solo se ejecutan para UN cliente específico (recibido por email) y siempre
// envían el email, ignorando si pasó el threshold de días o si es la hora correcta.
// No actualizan los campos restockEmailCount / lastRecommendationEmail para
// no afectar al ciclo normal del cron al usarlo en prueba.
// ---------------------------------------------------------------------------
async function forceRestockEmailForEmail(targetEmail) {
  // Antes: const customer = await prisma.customer.findUnique({ where: { email: targetEmail }, ... });
  // Comentado: búsqueda exacta; si el email del cliente tenía mayúsculas en la DB, la prueba
  // manual desde el panel fallaba con "Cliente no encontrado".
  const customer = await prisma.customer.findFirst({
    where: { email: { equals: targetEmail, mode: "insensitive" } },
    include: {
      orders: {
        where: { status: "APPROVED" },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  });
  if (!customer) throw new Error("Cliente no encontrado");
  if (customer.type !== "MAYORISTA") throw new Error("El cliente no es mayorista");
  if (customer.orders.length === 0) throw new Error("El cliente no tiene pedidos aprobados");

  const token = buildUnsubscribeToken(customer.id);
  const unsubscribeUrl = `${process.env.FRONTEND_URL}/unsubscribe/restock?token=${token}&id=${customer.id}`;
  await sendMayoristaRestockEmail(customer, unsubscribeUrl);
  return { sentTo: customer.email };
}

async function forceRecommendationEmailForEmail(targetEmail) {
  const settings = await getEmailCampaignSettings();
  const { productCount, featuredProductIds } = settings;

  // Antes: const customer = await prisma.customer.findUnique({ where: { email: targetEmail }, ... });
  // Comentado por el mismo motivo que en forceRestockEmailForEmail: búsqueda exacta.
  const customer = await prisma.customer.findFirst({
    where: { email: { equals: targetEmail, mode: "insensitive" } },
    include: {
      orders: {
        where: { status: "APPROVED" },
        orderBy: { createdAt: "desc" },
        take: 1,
        // Product usa relación M2M `categories`, no `categoryId` directo
        include: { items: { include: { product: { select: { id: true, categories: { select: { id: true } } } } } } },
      },
    },
  });
  if (!customer) throw new Error("Cliente no encontrado");
  if (customer.type !== "MINORISTA") throw new Error("El cliente no es minorista");
  if (customer.orders.length === 0) throw new Error("El cliente no tiene pedidos aprobados");

  const lastOrder = customer.orders[0];
  // Aplanar las categorías de todos los items (M2M → cada producto puede tener varias)
  const categoryIds = [
    ...new Set(
      lastOrder.items
        .flatMap((i) => i.product?.categories?.map((c) => c.id) || [])
        .filter(Boolean)
    ),
  ];
  const purchasedProductIds = lastOrder.items.map((i) => i.product?.id).filter(Boolean);

  let adminFeaturedProducts = [];
  if (featuredProductIds.length > 0) {
    adminFeaturedProducts = await prisma.product.findMany({
      where: { active: true, id: { in: featuredProductIds }, ...AVAILABLE_STOCK_FILTER },
    });
  }

  const categoryProducts = await prisma.product.findMany({
    // Filtro M2M con `some` + filtro de stock disponible
    where: {
      active: true,
      categories: { some: { id: { in: categoryIds } } },
      id: { notIn: purchasedProductIds },
      ...AVAILABLE_STOCK_FILTER,
    },
    take: productCount,
    orderBy: { createdAt: "desc" },
  });

  const seen = new Set();
  const products = [];
  for (const p of [...adminFeaturedProducts, ...categoryProducts]) {
    if (!seen.has(p.id) && products.length < productCount) {
      seen.add(p.id);
      products.push(p);
    }
  }
  if (products.length < productCount) {
    const extra = await prisma.product.findMany({
      where: {
        active: true,
        id: { notIn: [...purchasedProductIds, ...Array.from(seen)] },
        ...AVAILABLE_STOCK_FILTER,
      },
      take: productCount - products.length,
      orderBy: { createdAt: "desc" },
    });
    products.push(...extra);
  }

  if (products.length === 0) throw new Error("No hay productos para recomendar");

  await sendMinoristaRecommendationEmail(customer, products, unsubscribeUrls(customer.id).page);
  return { sentTo: customer.email, productsCount: products.length };
}

module.exports = {
  startCronJobs,
  buildUnsubscribeToken,
  runMayoristaRestock,
  runMinoristaRecommendations,
  forceRestockEmailForEmail,
  forceRecommendationEmailForEmail,
};
