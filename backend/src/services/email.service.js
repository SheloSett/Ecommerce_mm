const nodemailer = require("nodemailer");
const PDFDocument = require("pdfkit");
const path = require("path");
const fs = require("fs");
const https = require("https");
const http  = require("http");
const sharp = require("sharp");
// Datos que escribe el cliente dentro del HTML de los emails: siempre escapados (ver utils/escapeHtml.js)
const { escapeHtml: esc } = require("../utils/escapeHtml");
const { SHIPPING_NAMES, formatDeliveryDate, shippingAddressLines } = require("../utils/motoShipping");

// Historial de todo lo que sale (26/11/2026, ver services/messageLog.service.js)
const { logMessage } = require("./messageLog.service");

// Crea el transporte solo si las variables de entorno de SMTP están configuradas.
// extra: opciones adicionales de nodemailer (ver createBulkTransporter).
// log: anotar cada email en Emails → Historial (26/11/2026). La cola masiva no (ya queda en EmailRecipient).
function createTransporter(extra = {}, { log = true } = {}) {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_USER || !SMTP_PASS) return null;

  const port = parseInt(SMTP_PORT) || 587;

  // Antes: return nodemailer.createTransport({...}) directo. Ahora se envuelve sendMail para anotar en el
  // historial cada email que sale (o que falla, con el motivo), sin tocar cada aviso.
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST || "smtp.gmail.com",
    port,
    // 465 = SSL/TLS implícito (secure: true); 587 = STARTTLS (secure: false)
    secure: port === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    // Timeouts cortos: si Render bloquea el puerto, mejor fallar rápido que colgar 60s
    connectionTimeout: 10000,
    greetingTimeout:   10000,
    socketTimeout:     10000,
    ...extra,
  });
  if (!log) return transporter;
  const send = transporter.sendMail.bind(transporter);
  transporter.sendMail = async (opts, cb) => {
    try {
      const info = await send(opts);
      logMessage({ channel: "EMAIL", to: opts?.to, subject: opts?.subject, ok: true });
      if (typeof cb === "function") cb(null, info);
      return info;
    } catch (err) {
      logMessage({ channel: "EMAIL", to: opts?.to, subject: opts?.subject, ok: false, error: err.message });
      if (typeof cb === "function") { cb(err); return undefined; }
      throw err;
    }
  };
  return transporter;
}

// Transporte para los emails masivos (services/broadcast.service.js): UNA conexión reutilizada para
// toda la tanda. Con el transporte común cada email abre y autentica una conexión nueva, y Gmail
// corta con "too many login attempts" si eso pasa decenas de veces por minuto.
// null si el SMTP no está configurado. Quien lo usa tiene que llamar a .close() al terminar.
// log: false — cada email de la cola ya queda en EmailRecipient (no se repite en el historial).
function createBulkTransporter() {
  return createTransporter({ pool: true, maxConnections: 1, maxMessages: 100 }, { log: false });
}

// ─── Destinatarios de las notificaciones al admin ────────────────────────────
// Antes cada notificación usaba directamente `process.env.ADMIN_EMAIL`, que admite
// UN solo destinatario. El cliente pidió que los pedidos y las cotizaciones le
// lleguen también a una segunda casilla, así que ahora hay una lista.
//
// Se combinan tres fuentes y se deduplica (ignorando mayúsculas):
//   1. ADMIN_EMAIL      → admite varios separados por coma
//   2. ADMIN_EMAIL_CC   → opcional, para sumar casillas sin tocar la principal
//   3. la lista fija de acá abajo
//
// La lista fija existe para que esto funcione con solo deployar, sin depender de que
// alguien edite el .env del servidor. Para agregar o sacar una casilla se toca acá
// (o se define ADMIN_EMAIL_CC en el .env, que no requiere tocar código).
const EXTRA_ADMIN_RECIPIENTS = [
  "tuelectronica26@gmail.com", // pedido del cliente: quiere recibir compras y cotizaciones
];

function getAdminRecipients() {
  const fromEnv = [process.env.ADMIN_EMAIL, process.env.ADMIN_EMAIL_CC]
    .filter(Boolean)
    .join(",")
    .split(",");

  const todos = [...fromEnv, ...EXTRA_ADMIN_RECIPIENTS]
    .map((e) => String(e).trim().toLowerCase())
    .filter((e) => e.includes("@"));

  return [...new Set(todos)]; // nodemailer acepta un array en el campo "to"
}

// Formatea un número como moneda ARS
function formatARS(amount) {
  return new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS" }).format(amount ?? 0);
}

// Formatea un monto según su moneda (ARS o USD) — sin conversión, igual que formatPrice.js del
// frontend. Se usa para renderizar ítems de pedido que pueden estar en USD (ver OrderItem.currency).
function formatMoney(amount, currency) {
  if (currency === "USD") {
    return `USD ${Number(amount ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  return formatARS(amount);
}

// Totales separados por moneda. Order.total es una suma CRUDA de los ítems que no distingue moneda:
// en un pedido mixto (ver PaymentMethod.A_CONVENIR) un ítem de USD 25 le suma "25" como si fueran
// pesos, así que mostrarlo con formatARS le miente al cliente en el mail y en el PDF adjunto.
// Cuando el pedido es 100% en pesos —todos los que existían antes del selector de moneda— hasUsd es
// false y los templates siguen usando Order.total tal cual (con cupón e IVA ya aplicados).
function splitTotalsByCurrency(order) {
  const items = order?.items || [];
  const hasUsd = items.some((i) => i.currency === "USD");

  // Pedido guardado DESPUÉS de separar monedas: cada total ya viene en su campo, neto de cupón y
  // con IVA. Antes esta función siempre sumaba las líneas a precio de LISTA, así que el mail y el
  // PDF de un pedido mixto mostraban un total sin el descuento ni el IVA aplicados.
  if (order?.totalUsd != null) {
    return { hasUsd: true, totalArs: order.total || 0, totalUsd: order.totalUsd || 0 };
  }

  // Pedido mixto viejo (totalUsd == null): no hay forma de repartir el cupón/IVA entre monedas,
  // así que se reconstruye desde las líneas — exactamente lo que se hacía hasta ahora.
  const totalArs = items.filter((i) => (i.currency || "ARS") !== "USD").reduce((s, i) => s + i.price * i.quantity, 0);
  const totalUsd = items.filter((i) => i.currency === "USD").reduce((s, i) => s + i.price * i.quantity, 0);
  return { hasUsd, totalArs, totalUsd };
}

// Cómo se entrega el pedido, para el mail y el PDF (textos sin escapar: cada plantilla escapa lo suyo).
// El costo de envío ya está sumado en Order.total, así que tiene que verse como renglón para que la cuenta cierre.
function shippingInfo(order) {
  if (!order?.shippingMethod) return null;
  // Si el admin lo pasó a retiro, la dirección queda guardada (por si vuelve a envío) pero ya no va.
  const address = order.shippingMethod === "RETIRO" ? null : order.shippingAddress;
  const isMoto = order.shippingMethod === "MOTO";
  return {
    name: (SHIPPING_NAMES[order.shippingMethod] || order.shippingMethod) + (isMoto && address?.zoneName ? ` (${address.zoneName})` : ""),
    lines: shippingAddressLines(address),
    when: isMoto && address?.deliveryDate ? `Entrega estimada: ${formatDeliveryDate(address.deliveryDate)}` : "",
    // El correo no tiene tarifa cargada: la confirma la tienda después de la compra.
    costPending: order.shippingMethod === "CORREO_ARGENTINO" && !(order.shippingCost > 0),
  };
}

// Resuelve la ruta local de una imagen de producto.
// Las imágenes se guardan en la DB como "/uploads/filename.jpg" → extrae solo el filename.
function resolveImagePath(imageName) {
  if (!imageName) return null;
  const filename = path.basename(imageName); // extrae "filename.jpg" de "/uploads/filename.jpg"
  const p = path.join(__dirname, "../../uploads", filename);
  return fs.existsSync(p) ? p : null;
}

// Convierte una URL de Cloudinary a JPG compatible con pdfkit.
// pdfkit solo soporta JPG y PNG. Cloudinary puede tener f_webp en las transformaciones
// Y la extensión .webp — hay que limpiar ambas cosas para obtener un JPG válido.
function cloudinaryToPdfCompatible(url) {
  if (!url.includes("res.cloudinary.com")) return url;
  // 1. Reemplazar f_webp/f_gif/f_avif por f_jpg en los parámetros de transformación
  let result = url.replace(/\bf_(webp|gif|avif|bmp|tiff|svg)\b/gi, "f_jpg");
  // 2. Reemplazar la extensión del archivo por .jpg
  result = result.replace(/\.(webp|gif|avif|bmp|tiff|svg)(\?|$)/gi, ".jpg$2");
  return result;
}

// Descarga una imagen desde una URL HTTP/HTTPS y retorna su Buffer (o null si falla).
// Sigue redirects (Cloudinary puede redirigir) y loguea el error para diagnóstico.
function fetchImageBuffer(url, redirectsLeft = 4) {
  return new Promise((resolve) => {
    try {
      const isHttps = url.startsWith("https");
      const client  = isHttps ? https : http;
      // rejectUnauthorized:false solo para descarga de imágenes de CDN propio
      const options = isHttps ? { rejectUnauthorized: false } : {};

      const req = client.get(url, options, (res) => {
        // Seguir redirects (301/302/307/308)
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const next = res.headers.location.startsWith("http")
            ? res.headers.location
            : new URL(res.headers.location, url).href;
          resolve(fetchImageBuffer(next, redirectsLeft - 1));
          return;
        }
        if (res.statusCode !== 200) {
          console.warn(`[PDF IMG] HTTP ${res.statusCode} — ${url}`);
          res.resume();
          resolve(null);
          return;
        }
        const chunks = [];
        res.on("data",  (c) => chunks.push(c));
        res.on("end",   () => resolve(Buffer.concat(chunks)));
        res.on("error", (e) => { console.warn(`[PDF IMG] Stream error: ${e.message}`); resolve(null); });
      });

      req.on("error",   (e) => { console.warn(`[PDF IMG] Request error: ${e.message} — ${url}`); resolve(null); });
      req.setTimeout(15000, () => { console.warn(`[PDF IMG] Timeout — ${url}`); req.destroy(); resolve(null); });
    } catch (e) {
      console.warn(`[PDF IMG] Excepción: ${e.message}`);
      resolve(null);
    }
  });
}

// Devuelve el mime type de un archivo de imagen según su extensión
function imageMime(imageName) {
  const ext = path.extname(imageName).toLowerCase();
  if (ext === ".png")  return "image/png";
  if (ext === ".webp") return "image/webp";
  return "image/jpeg";
}

// Indica si pdfkit puede renderizar esta imagen (no soporta WebP)
function isPdfCompatible(imageName) {
  const ext = path.extname(imageName || "").toLowerCase();
  return ext === ".jpg" || ext === ".jpeg" || ext === ".png";
}

// Devuelve los datos bancarios desde variables de entorno (null si no están configurados).
// Soporta BANK_CVU (MercadoPago) y BANK_CBU (banco tradicional) — usa el que esté definido.
function getBankDetails() {
  const { BANK_NAME, BANK_ACCOUNT_NAME, BANK_CVU, BANK_CBU, BANK_ALIAS, BANK_ACCOUNT_NUMBER } = process.env;
  const cvu = BANK_CVU || BANK_CBU || null; // CVU de MP tiene prioridad sobre CBU bancario
  // Solo retorna el objeto si al menos hay CVU/CBU o alias configurado
  if (!cvu && !BANK_ALIAS) return null;
  return {
    banco:   BANK_NAME         || null,
    titular: BANK_ACCOUNT_NAME || null,
    cvu,                               // puede ser CVU o CBU según lo que haya
    alias:   BANK_ALIAS        || null,
    cuenta:  BANK_ACCOUNT_NUMBER || null,
  };
}

// ─── Generador de PDF ────────────────────────────────────────────────────────
// Genera un Buffer PDF con la tabla de items de la orden.
// type: "Pedido" | "Cotización"
// showBankDetails: si true, agrega un bloque con los datos bancarios al final
async function buildOrderPdf(order, type = "Pedido", showBankDetails = false) {
  // Pre-descarga de imágenes: Cloudinary no tiene archivos locales, hay que bajarlos.
  // resolveImagePath retornaba null para URLs https:// → imágenes grises en el PDF.
  const items = order.items || [];
  const imageBuffers = await Promise.all(items.map(async (item) => {
    const imgName = item.product?.images?.[0] || null;
    if (!imgName) return null;
    if (imgName.startsWith("http")) {
      // URL de Cloudinary: limpiar f_webp y extensión para que pdfkit reciba un JPG
      const url = cloudinaryToPdfCompatible(imgName);
      return fetchImageBuffer(url);
    }
    // Imagen local: leer del disco y convertir a JPG si es WebP (pdfkit no soporta WebP)
    const localPath = resolveImagePath(imgName);
    if (!localPath) return null;
    const buf = fs.readFileSync(localPath);
    if (isPdfCompatible(imgName)) return buf;
    // WebP u otro formato incompatible: convertir a JPEG con sharp
    try {
      return await sharp(buf).jpeg({ quality: 80 }).toBuffer();
    } catch (e) {
      console.warn(`[PDF IMG] Sharp error convirtiendo ${imgName}: ${e.message}`);
      return null;
    }
  }));

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 50 });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const BRAND    = "#1e293b";
    const ACCENT   = "#3b82f6";
    const ROW_EVEN = "#f8fafc";
    const PAGE_W   = 595 - 100; // A4 width - margins

    // ── Header ──────────────────────────────────────────────────────────────
    doc.rect(0, 0, 595, 70).fill(BRAND);
    doc
      .fillColor("white")
      .fontSize(22)
      .font("Helvetica-Bold")
      .text("IGWT Store", 50, 20, { width: PAGE_W, align: "center" });
    doc
      .fontSize(11)
      .font("Helvetica")
      .text(`${type} #${order.id}`, 50, 46, { width: PAGE_W, align: "center" });

    doc.fillColor("black").moveDown(3);

    // ── Datos del cliente ────────────────────────────────────────────────────
    const infoY = 90;
    doc.fontSize(10).font("Helvetica-Bold").fillColor(BRAND).text("Datos del cliente:", 50, infoY);
    doc.font("Helvetica").fillColor("#334155").fontSize(9);
    doc.text(`Nombre:   ${order.customerName}`,  50, infoY + 14);
    doc.text(`Email:    ${order.customerEmail}`,  50, infoY + 26);
    if (order.customerPhone)
      doc.text(`Teléfono: ${order.customerPhone}`, 50, infoY + 38);

    const dateStr = new Date(order.createdAt || Date.now()).toLocaleDateString("es-AR");
    doc.text(`Fecha:    ${dateStr}`, 320, infoY + 14);

    const delivery = shippingInfo(order);
    const deliveryLines = delivery
      ? [`Entrega:  ${delivery.name}`, ...delivery.lines, delivery.when, delivery.costPending ? "Costo de envío a confirmar" : ""].filter(Boolean)
      : [];
    deliveryLines.forEach((line, i) => {
      // Un renglón por dato: la altura de la tabla se calcula contando renglones. Con height, lo largo se corta con "...".
      doc.text(line, 320, infoY + 26 + i * 12, { width: 225, height: 11, ellipsis: true });
    });

    // ── Tabla ────────────────────────────────────────────────────────────────
    // Columnas: # | Imagen | Producto | Precio unit. | Cant. | Subtotal
    const cols = { num: 25, img: 55, name: 185, price: 90, qty: 45, subtotal: 95 };
    const tableX = 50;
    const tableW = PAGE_W;
    const rowH   = 52;
    const headerH = 22;
    // La tabla arranca debajo de lo que sea más largo: los datos del cliente o los de la entrega.
    // Antes: let tableY = order.customerPhone ? infoY + 62 : infoY + 50;
    let tableY = Math.max(order.customerPhone ? infoY + 62 : infoY + 50, infoY + 38 + deliveryLines.length * 12);

    // Cabecera
    doc.rect(tableX, tableY, tableW, headerH).fill(BRAND);
    doc.fillColor("white").fontSize(8).font("Helvetica-Bold");

    let cx = tableX + 4;
    doc.text("#",            cx, tableY + 7, { width: cols.num });  cx += cols.num;
    doc.text("Imagen",       cx, tableY + 7, { width: cols.img });  cx += cols.img;
    doc.text("Producto",     cx, tableY + 7, { width: cols.name }); cx += cols.name;
    doc.text("Precio unit.", cx, tableY + 7, { width: cols.price, align: "right" }); cx += cols.price;
    doc.text("Cant.",        cx, tableY + 7, { width: cols.qty,   align: "center" }); cx += cols.qty;
    doc.text("Subtotal",     cx, tableY + 7, { width: cols.subtotal - 4, align: "right" });

    let rowY = tableY + headerH;

    const items = order.items || [];
    items.forEach((item, idx) => {
      // Fondo alternado
      if (idx % 2 === 0) doc.rect(tableX, rowY, tableW, rowH).fill(ROW_EVEN);

      // Línea separadora
      doc.rect(tableX, rowY + rowH - 0.5, tableW, 0.5).fill("#e2e8f0");

      cx = tableX + 4;

      // #
      doc.fillColor("#94a3b8").fontSize(8).font("Helvetica")
        .text(String(idx + 1), cx, rowY + rowH / 2 - 4, { width: cols.num });
      cx += cols.num;

      // Imagen — usa el buffer pre-descargado (Cloudinary o local)
      const imgBuffer = imageBuffers[idx];
      if (imgBuffer) {
        try {
          doc.image(imgBuffer, cx + 4, rowY + 6, { width: 40, height: 40, fit: [40, 40] });
        } catch (_) {
          // ignorar si el buffer no es una imagen válida para pdfkit
          doc.rect(cx + 4, rowY + 6, 40, 40).fill("#cbd5e1");
        }
      } else {
        doc.rect(cx + 4, rowY + 6, 40, 40).fill("#e2e8f0");
      }
      cx += cols.img;

      // Nombre del producto
      const name = item.product?.name || item.name || "Producto";
      doc.fillColor("#1e293b").fontSize(9).font("Helvetica-Bold")
        .text(name, cx, rowY + rowH / 2 - 5, { width: cols.name - 4, lineBreak: false });
      cx += cols.name;

      // Precio unitario
      doc.fillColor("#475569").fontSize(9).font("Helvetica")
        .text(formatMoney(item.price, item.currency), cx, rowY + rowH / 2 - 5, { width: cols.price, align: "right" });
      cx += cols.price;

      // Cantidad
      doc.text(String(item.quantity), cx, rowY + rowH / 2 - 5, { width: cols.qty, align: "center" });
      cx += cols.qty;

      // Subtotal
      doc.fillColor("#1e293b").font("Helvetica-Bold")
        .text(formatMoney(item.price * item.quantity, item.currency), cx, rowY + rowH / 2 - 5, {
          width: cols.subtotal - 8, align: "right",
        });

      rowY += rowH;
    });

    // Fila del descuento por monto (Black Friday, etc.). Va antes del cupón porque se aplica primero.
    if (order.promoDiscount > 0) {
      doc.rect(tableX, rowY, tableW, 22).fill("#f0fdf4");
      doc.fillColor("#16a34a").fontSize(9).font("Helvetica-Bold")
        .text(
          `${order.promoRule?.name || "Promo"}${order.promoPercent ? ` (${order.promoPercent}%)` : ""}`,
          tableX + 8, rowY + 6,
          { width: tableW - cols.subtotal - 8 }
        );
      doc.text(
        `- ${formatARS(order.promoDiscount)}`,
        tableX + tableW - cols.subtotal - 4, rowY + 6,
        { width: cols.subtotal - 4, align: "right" }
      );
      rowY += 22;
    }

    // Fila de cupón (si aplica)
    if (order.couponDiscount > 0) {
      doc.rect(tableX, rowY, tableW, 22).fill("#f0fdf4");
      doc.fillColor("#16a34a").fontSize(9).font("Helvetica-Bold")
        .text(
          `Cupón aplicado${order.coupon?.code ? ` (${order.coupon.code})` : ""}`,
          tableX + 8, rowY + 6,
          { width: tableW - cols.subtotal - 8 }
        );
      // Si el pedido tiene descuento tambien en dolares, se agrega en la misma fila. Nunca se suman.
      doc.text(
        `- ${formatARS(order.couponDiscount)}${order.couponDiscountUsd > 0 ? ` · - ${formatMoney(order.couponDiscountUsd, "USD")}` : ""}`,
        tableX + tableW - cols.subtotal - 4, rowY + 6,
        { width: cols.subtotal - 4, align: "right" }
      );
      rowY += 22;
    }

    // Fila de IVA (si solicitó factura)
    if (order.wantsInvoice && order.ivaAmount > 0) {
      doc.rect(tableX, rowY, tableW, 22).fill("#eff6ff");
      doc.fillColor("#2563eb").fontSize(9).font("Helvetica-Bold")
        .text("IVA (21%)", tableX + 8, rowY + 6, { width: tableW - cols.subtotal - 8 });
      doc.text(
        `+ ${formatARS(order.ivaAmount)}${order.ivaAmountUsd > 0 ? ` · + ${formatMoney(order.ivaAmountUsd, "USD")}` : ""}`,
        tableX + tableW - cols.subtotal - 4, rowY + 6,
        { width: cols.subtotal - 4, align: "right" }
      );
      rowY += 22;
    }

    // Fila de envío (ya está sumado en el total)
    if (order.shippingCost > 0) {
      doc.rect(tableX, rowY, tableW, 22).fill("#f1f5f9");
      doc.fillColor("#334155").fontSize(9).font("Helvetica-Bold")
        .text(delivery?.name || "Envío", tableX + 8, rowY + 6, { width: tableW - cols.subtotal - 8 });
      doc.text(
        `+ ${formatARS(order.shippingCost)}`,
        tableX + tableW - cols.subtotal - 4, rowY + 6,
        { width: cols.subtotal - 4, align: "right" }
      );
      rowY += 22;
    }

    // Fila de total
    // COMENTADO: un solo TOTAL formateado siempre en pesos. En un pedido mixto Order.total suma
    // dólares y pesos como si fueran la misma unidad, así que el PDF le mostraba al cliente un
    // "$525,00" que no existe (eran AR$500 + USD 25). Ahora se separa por moneda.
    // doc.rect(tableX, rowY, tableW, 28).fill(ACCENT);
    // doc.fillColor("white").fontSize(11).font("Helvetica-Bold")
    //   .text("TOTAL", tableX + 8, rowY + 8, { width: tableW - cols.subtotal - 8 });
    // doc.text(formatARS(order.total), tableX + tableW - cols.subtotal - 4, rowY + 8, {
    //   width: cols.subtotal - 4, align: "right",
    // });
    const totalRow = (label, amount) => {
      doc.rect(tableX, rowY, tableW, 28).fill(ACCENT);
      doc.fillColor("white").fontSize(11).font("Helvetica-Bold")
        .text(label, tableX + 8, rowY + 8, { width: tableW - cols.subtotal - 8 });
      doc.text(amount, tableX + tableW - cols.subtotal - 4, rowY + 8, {
        width: cols.subtotal - 4, align: "right",
      });
    };
    const pdfTotals = splitTotalsByCurrency(order);
    if (pdfTotals.hasUsd) {
      // Pedido mixto: una fila por moneda, sin convertir. rowY avanza solo entre filas para que
      // el bloque de datos bancarios / footer de abajo siga cayendo debajo de la última.
      if (pdfTotals.totalArs > 0) {
        totalRow("TOTAL ARS", formatARS(pdfTotals.totalArs));
        rowY += 28;
      }
      totalRow("TOTAL USD", formatMoney(pdfTotals.totalUsd, "USD"));
    } else {
      totalRow("TOTAL", formatARS(order.total));
    }

    // Datos bancarios (solo si showBankDetails = true y hay datos configurados)
    if (showBankDetails) {
      const bank = getBankDetails();
      if (bank) {
        const bankY = rowY + 36;
        doc.rect(tableX, bankY, tableW, 14).fill("#2563eb");
        doc.fillColor("white").fontSize(8).font("Helvetica-Bold")
          .text("DATOS PARA TRANSFERENCIA BANCARIA", tableX + 6, bankY + 3, { width: tableW });

        let bY = bankY + 20;
        doc.fillColor("#1e293b").fontSize(9).font("Helvetica-Bold");
        if (bank.banco)   { doc.text(`Banco:`,   tableX,      bY); doc.font("Helvetica").text(bank.banco,   tableX + 70, bY, { width: tableW - 70 }); bY += 14; }
        if (bank.titular) { doc.font("Helvetica-Bold").text(`Titular:`, tableX, bY); doc.font("Helvetica").text(bank.titular, tableX + 70, bY, { width: tableW - 70 }); bY += 14; }
        if (bank.cvu)     { doc.font("Helvetica-Bold").text(`CVU/CBU:`, tableX, bY); doc.font("Helvetica").text(bank.cvu,     tableX + 70, bY, { width: tableW - 70 }); bY += 14; }
        if (bank.alias)   { doc.font("Helvetica-Bold").text(`Alias:`,   tableX, bY); doc.font("Helvetica").text(bank.alias,   tableX + 70, bY, { width: tableW - 70 }); bY += 14; }
        if (bank.cuenta)  { doc.font("Helvetica-Bold").text(`Cuenta:`,  tableX, bY); doc.font("Helvetica").text(bank.cuenta,  tableX + 70, bY, { width: tableW - 70 }); bY += 14; }

        doc.fillColor("#94a3b8").fontSize(8).font("Helvetica")
          .text("Gracias por elegirnos · IGWT Store", tableX, bY + 12, { width: tableW, align: "center" });
      } else {
        // No hay datos bancarios configurados → solo footer
        doc.fillColor("#94a3b8").fontSize(8).font("Helvetica")
          .text("Gracias por elegirnos · IGWT Store", tableX, rowY + 50, { width: tableW, align: "center" });
      }
    } else {
      // Footer normal
      doc.fillColor("#94a3b8").fontSize(8).font("Helvetica")
        .text("Gracias por elegirnos · IGWT Store", tableX, rowY + 50, {
          width: tableW, align: "center",
        });
    }

    doc.end();
  });
}

// ─── Generador de HTML ───────────────────────────────────────────────────────
// Genera el cuerpo HTML del email con la tabla de items.
// Usa CID attachments (imágenes embebidas por Content-ID) para compatibilidad
// con Gmail y otros clientes que bloquean data URLs.
// Retorna { html, attachments } donde attachments son los objetos nodemailer con cid.
// showBankDetails: si true, agrega bloque de datos bancarios al final (solo transferencia)
function buildOrderHtml(order, { title, subtitle, footer, type = "Pedido", showBankDetails = false }) {
  const items = order.items || [];
  const attachments = []; // acumula { filename, path, cid, contentType }

  const rowsHtml = items.map((item, idx) => {
    const imgName = item.product?.images?.[0] || null;
    const name    = item.product?.name || item.name || "Producto";
    const bg      = idx % 2 === 0 ? "#f8fafc" : "#ffffff";

    let imgCell;
    if (imgName && imgName.startsWith("http")) {
      // URL de Cloudinary: usar directamente en el src — no necesita CID ni archivo local.
      // Antes se intentaba resolveImagePath() que buscaba en disco → siempre null → sin imagen.
      imgCell = `<img src="${imgName}" width="48" height="48" style="border-radius:6px;object-fit:cover;display:block;">`;
    } else if (imgName) {
      // Imagen local (fallback): usar CID attachment
      const imgPath = resolveImagePath(imgName);
      if (imgPath) {
        const cid = `img-${idx}@igwt`;
        attachments.push({ filename: path.basename(imgPath), path: imgPath, cid, contentType: imageMime(imgPath) });
        imgCell = `<img src="cid:${cid}" width="48" height="48" style="border-radius:6px;object-fit:cover;display:block;">`;
      } else {
        imgCell = `<div style="width:48px;height:48px;background:#e2e8f0;border-radius:6px;text-align:center;line-height:48px;font-size:20px;">📦</div>`;
      }
    } else {
      imgCell = `<div style="width:48px;height:48px;background:#e2e8f0;border-radius:6px;text-align:center;line-height:48px;font-size:20px;">📦</div>`;
    }

    return `
      <tr style="background:${bg};">
        <td style="padding:10px 12px;color:#94a3b8;font-size:12px;text-align:center;">${idx + 1}</td>
        <td style="padding:8px 12px;">${imgCell}</td>
        <td style="padding:10px 12px;font-weight:600;color:#1e293b;font-size:13px;">${name}</td>
        <td style="padding:10px 12px;color:#475569;font-size:13px;text-align:right;">${formatMoney(item.price, item.currency)}</td>
        <td style="padding:10px 12px;color:#475569;font-size:13px;text-align:center;">${item.quantity}</td>
        <td style="padding:10px 12px;font-weight:700;color:#1e293b;font-size:13px;text-align:right;">${formatMoney(item.price * item.quantity, item.currency)}</td>
      </tr>`;
  }).join("");

  // Filas de TOTAL: una sola en pesos para los pedidos de siempre, o una por moneda si el pedido
  // mezcla ARS y USD (ver splitTotalsByCurrency — no se convierte nada, se muestran por separado).
  const htmlTotals = splitTotalsByCurrency(order);
  const totalRow = (label, amount) => `
                <tr style="background:#3b82f6;">
                  <td colspan="5" style="padding:12px 16px;color:#ffffff;font-weight:700;font-size:14px;">${label}</td>
                  <td style="padding:12px 16px;color:#ffffff;font-weight:700;font-size:15px;text-align:right;">${amount}</td>
                </tr>`;
  const totalRowsHtml = htmlTotals.hasUsd
    ? (htmlTotals.totalArs > 0 ? totalRow("TOTAL ARS", formatARS(htmlTotals.totalArs)) : "")
      + totalRow("TOTAL USD", formatMoney(htmlTotals.totalUsd, "USD"))
    : totalRow("TOTAL", formatARS(order.total));

  // Entrega: método, dirección y, en la moto, el día estimado.
  const delivery = shippingInfo(order);
  const deliveryRow = (text) => `<p style="margin:2px 0 0;font-size:13px;color:#334155;">${text}</p>`;
  const deliveryHtml = delivery
    ? [
        deliveryRow(`<strong>Entrega:</strong> ${esc(delivery.name)}`),
        ...delivery.lines.map((line) => deliveryRow(esc(line))),
        delivery.when ? deliveryRow(`<strong>${esc(delivery.when)}</strong>`) : "",
        delivery.costPending ? deliveryRow("El costo del envío no está incluido: te lo confirmamos por WhatsApp.") : "",
      ].join("")
    : "";

  const html = `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:32px 0;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">

        <!-- Header -->
        <tr>
          <td style="background:#1e293b;padding:28px 40px;text-align:center;">
            <p style="margin:0;color:#94a3b8;font-size:12px;letter-spacing:2px;text-transform:uppercase;">IGWT Store</p>
            <h1 style="margin:6px 0 0;color:#ffffff;font-size:22px;font-weight:700;">${title}</h1>
            <p style="margin:4px 0 0;color:#64748b;font-size:13px;">${type} #${order.id}</p>
          </td>
        </tr>

        <!-- Subtítulo -->
        <tr>
          <td style="padding:28px 40px 8px;">
            <p style="margin:0;color:#334155;font-size:15px;">Hola <strong>${esc(order.customerName)}</strong>,</p>
            <p style="margin:8px 0 0;color:#64748b;font-size:14px;">${subtitle}</p>
          </td>
        </tr>

        <!-- Info cliente -->
        <tr>
          <td style="padding:16px 40px;">
            <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border-radius:10px;padding:0;">
              <tr>
                <td style="padding:14px 18px;">
                  <p style="margin:0 0 4px;font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:1px;">Datos del pedido</p>
                  <p style="margin:0;font-size:13px;color:#334155;"><strong>Cliente:</strong> ${esc(order.customerName)}</p>
                  <p style="margin:2px 0 0;font-size:13px;color:#334155;"><strong>Email:</strong> ${esc(order.customerEmail)}</p>
                  ${order.customerPhone ? `<p style="margin:2px 0 0;font-size:13px;color:#334155;"><strong>Teléfono:</strong> ${esc(order.customerPhone)}</p>` : ""}
                  <p style="margin:2px 0 0;font-size:13px;color:#334155;"><strong>Fecha:</strong> ${new Date(order.createdAt || Date.now()).toLocaleDateString("es-AR")}</p>
                  ${deliveryHtml}
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- Tabla de productos -->
        <tr>
          <td style="padding:0 40px 24px;">
            <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;border-radius:10px;overflow:hidden;">
              <!-- Cabecera -->
              <thead>
                <tr style="background:#1e293b;">
                  <th style="padding:10px 12px;color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:1px;text-align:center;font-weight:600;width:30px;">#</th>
                  <th style="padding:10px 12px;color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:1px;width:60px;"></th>
                  <th style="padding:10px 12px;color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:1px;text-align:left;font-weight:600;">Producto</th>
                  <th style="padding:10px 12px;color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:1px;text-align:right;font-weight:600;">Precio unit.</th>
                  <th style="padding:10px 12px;color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:1px;text-align:center;font-weight:600;">Cant.</th>
                  <th style="padding:10px 12px;color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:1px;text-align:right;font-weight:600;">Subtotal</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
              <!-- Cupón de descuento (si aplica) -->
              <tfoot>
                ${order.promoDiscount > 0 ? `
                <tr style="background:#f0fdf4;">
                  <td colspan="5" style="padding:10px 16px;color:#16a34a;font-size:13px;font-weight:600;">
                    🎉 ${esc(order.promoRule?.name || "Promo")}${order.promoPercent ? ` (${order.promoPercent}% off)` : ""}
                  </td>
                  <td style="padding:10px 16px;color:#16a34a;font-weight:700;font-size:13px;text-align:right;">
                    - ${formatARS(order.promoDiscount)}
                  </td>
                </tr>` : ""}
                ${order.couponDiscount > 0 ? `
                <tr style="background:#f0fdf4;">
                  <td colspan="5" style="padding:10px 16px;color:#16a34a;font-size:13px;font-weight:600;">
                    🏷️ Cupón aplicado${order.coupon?.code ? ` (${order.coupon.code})` : ""}
                  </td>
                  <td style="padding:10px 16px;color:#16a34a;font-weight:700;font-size:13px;text-align:right;">
                    - ${formatARS(order.couponDiscount)}${order.couponDiscountUsd > 0 ? `<br>- ${formatMoney(order.couponDiscountUsd, "USD")}` : ""}
                  </td>
                </tr>` : ""}
                ${order.wantsInvoice && order.ivaAmount > 0 ? `
                <tr style="background:#eff6ff;">
                  <td colspan="5" style="padding:10px 16px;color:#2563eb;font-size:13px;font-weight:600;">
                    🧾 IVA (21%)
                  </td>
                  <td style="padding:10px 16px;color:#2563eb;font-weight:700;font-size:13px;text-align:right;">
                    + ${formatARS(order.ivaAmount)}${order.ivaAmountUsd > 0 ? `<br>+ ${formatMoney(order.ivaAmountUsd, "USD")}` : ""}
                  </td>
                </tr>` : ""}
                ${order.shippingCost > 0 ? `
                <tr style="background:#f8fafc;">
                  <td colspan="5" style="padding:10px 16px;color:#334155;font-size:13px;font-weight:600;">
                    🚚 ${esc(delivery?.name || "Envío")}
                  </td>
                  <td style="padding:10px 16px;color:#334155;font-weight:700;font-size:13px;text-align:right;">
                    + ${formatARS(order.shippingCost)}
                  </td>
                </tr>` : ""}
                <!-- COMENTADO: acá iba una sola fila TOTAL con formatARS(order.total). En un pedido
                     mixto Order.total suma dólares y pesos como si fueran la misma unidad, así que
                     el mail mostraba un total que no existe. Ahora las filas las arma
                     totalRowsHtml (ver splitTotalsByCurrency): una por moneda si el pedido es
                     mixto, o la de siempre en pesos si no lo es.
                     No se deja el código original tal cual porque este bloque vive dentro de un
                     template literal: una interpolación se evalúa igual estando comentada. -->
                ${totalRowsHtml}
              </tfoot>
            </table>
          </td>
        </tr>

        <!-- Footer del email -->
        <tr>
          <td style="padding:20px 40px ${showBankDetails && getBankDetails() ? "16px" : "32px"};">
            <p style="margin:0;color:#475569;font-size:13px;line-height:1.6;">${footer}</p>
          </td>
        </tr>

        ${(() => {
          // Bloque de datos bancarios — solo se renderiza si showBankDetails=true y hay datos
          if (!showBankDetails) return "";
          const bank = getBankDetails();
          if (!bank) return "";
          const rows = [
            bank.banco   ? `<tr><td style="padding:3px 0;font-size:13px;color:#1e293b;"><strong>Banco:</strong> ${bank.banco}</td></tr>` : "",
            bank.titular ? `<tr><td style="padding:3px 0;font-size:13px;color:#1e293b;"><strong>Titular:</strong> ${bank.titular}</td></tr>` : "",
            bank.cvu     ? `<tr><td style="padding:3px 0;font-size:13px;color:#1e293b;"><strong>CVU / CBU:</strong> <span style="font-family:monospace;background:#e0f2fe;padding:1px 6px;border-radius:4px;">${bank.cvu}</span></td></tr>` : "",
            bank.alias   ? `<tr><td style="padding:3px 0;font-size:13px;color:#1e293b;"><strong>Alias:</strong> <span style="font-family:monospace;background:#e0f2fe;padding:1px 6px;border-radius:4px;">${bank.alias}</span></td></tr>` : "",
            bank.cuenta  ? `<tr><td style="padding:3px 0;font-size:13px;color:#1e293b;"><strong>Nro. de cuenta:</strong> ${bank.cuenta}</td></tr>` : "",
          ].join("");
          return `
        <tr>
          <td style="padding:0 40px 28px;">
            <table width="100%" cellpadding="0" cellspacing="0"
                   style="background:#eff6ff;border-radius:10px;border-left:4px solid #3b82f6;">
              <tr>
                <td style="padding:16px 20px;">
                  <p style="margin:0 0 10px;font-size:11px;color:#2563eb;font-weight:700;
                             text-transform:uppercase;letter-spacing:1px;">
                    🏦 Datos para transferencia bancaria
                  </p>
                  <table cellpadding="0" cellspacing="0">${rows}</table>
                  <p style="margin:10px 0 0;font-size:12px;color:#64748b;">
                    Una vez realizada la transferencia, envianos el comprobante por WhatsApp o respondiendo este email.
                  </p>
                </td>
              </tr>
            </table>
          </td>
        </tr>`;
        })()}

        <!-- Pie -->
        <tr>
          <td style="background:#f8fafc;padding:16px 40px;border-top:1px solid #e2e8f0;text-align:center;">
            <p style="margin:0;color:#94a3b8;font-size:11px;">© IGWT Store · Gracias por elegirnos</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  return { html, attachments };
}

// ─── Emails de mayorista ─────────────────────────────────────────────────────

async function sendMayoristaRequestEmail({ customerName, customerEmail, message }) {
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!adminEmail) {
    console.log(`[EMAIL OMITIDO] Solicitud mayorista de ${customerName} <${customerEmail}>`);
    return;
  }

  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Solicitud mayorista de ${customerName} <${customerEmail}>`);
    return;
  }

  const body = `Nueva solicitud mayorista\nCliente: ${customerName}\nEmail: ${customerEmail}\n${message ? `Mensaje: ${message}` : "Sin mensaje adicional"}\n\nIngresá al panel de administración para aprobar o rechazar la solicitud.`.trim();

  try {
    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      to: adminEmail,
      subject: `Solicitud mayorista - ${customerName}`,
      text: body,
    });
    console.log(`[EMAIL] Notificación enviada a ${adminEmail}`);
  } catch (err) {
    console.error("[EMAIL ERROR]", err.message);
  }
}

async function sendMayoristaApprovedEmail({ customerName, customerEmail }) {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Solicitud aprobada para ${customerEmail}`);
    return;
  }

  const body = `Hola ${customerName},\n\n¡Tu solicitud para pasar a cuenta Mayorista fue APROBADA!\n\nPara ver los cambios, cerrá sesión y volvé a iniciar sesión en la tienda.\n\nGracias por confiar en nosotros.`.trim();

  try {
    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      to: customerEmail,
      subject: "¡Tu solicitud mayorista fue aprobada!",
      text: body,
    });
    console.log(`[EMAIL] Aprobación enviada a ${customerEmail}`);
  } catch (err) {
    console.error("[EMAIL ERROR]", err.message);
  }
}

async function sendMayoristaRejectedEmail({ customerName, customerEmail }) {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Solicitud rechazada para ${customerEmail}`);
    return;
  }

  const body = `Hola ${customerName},\n\nLamentablemente tu solicitud para pasar a cuenta Mayorista fue rechazada en esta oportunidad.\n\nSi tenés alguna consulta, podés contactarnos respondiendo este email.\n\nGracias.`.trim();

  try {
    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      to: customerEmail,
      subject: "Solicitud mayorista - Estado actualizado",
      text: body,
    });
    console.log(`[EMAIL] Rechazo enviado a ${customerEmail}`);
  } catch (err) {
    console.error("[EMAIL ERROR]", err.message);
  }
}

// ─── Emails de pedidos ───────────────────────────────────────────────────────

// Confirmación al cliente — EFECTIVO o TRANSFERENCIA
async function sendOrderConfirmationToCustomer(order) {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Confirmación pedido #${order.id} a ${order.customerEmail}`);
    return;
  }

  const methodLabel = order.paymentMethod === "EFECTIVO" ? "Efectivo" : "Transferencia bancaria";
  const isTransfer  = order.paymentMethod === "TRANSFERENCIA";
  const instructions =
    isTransfer
      ? "A continuación encontrás los datos para realizar la transferencia. Una vez abonado, envianos el comprobante."
      : "Te contactaremos para coordinar el pago en efectivo y la entrega.";

  try {
    const { html, attachments: imgAttachments } = buildOrderHtml(order, {
      title: "¡Pedido recibido! 🎉",
      subtitle: `Tu pedido fue registrado correctamente. Método de pago: <strong>${methodLabel}</strong>.`,
      footer: instructions,
      type: "Pedido",
      showBankDetails: isTransfer, // muestra bloque bancario solo si es transferencia
    });
    const pdfBuffer = await buildOrderPdf(order, "Pedido", isTransfer); // idem en el PDF

    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      to: order.customerEmail,
      subject: `Pedido #${order.id} recibido — IGWT Store`,
      html,
      attachments: [
        ...imgAttachments,
        { filename: `pedido-${order.id}.pdf`, content: pdfBuffer, contentType: "application/pdf" },
      ],
    });
    console.log(`[EMAIL] Confirmación pedido #${order.id} enviada a ${order.customerEmail}`);
  } catch (err) {
    console.error("[EMAIL ERROR]", err.message);
  }
}

// Notificación al admin — pedido con pago manual
async function sendOrderNotificationToAdmin(order) {
  // Antes: const adminEmail = process.env.ADMIN_EMAIL; if (!adminEmail) { ... }
  // Comentado: mandaba a una sola casilla. Ahora va a todas las de getAdminRecipients().
  const adminEmails = getAdminRecipients();
  if (adminEmails.length === 0) {
    console.log(`[EMAIL OMITIDO] Nuevo pedido #${order.id} de ${order.customerName}`);
    return;
  }

  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Nuevo pedido #${order.id} de ${order.customerName}`);
    return;
  }

  const methodLabel = order.paymentMethod === "EFECTIVO" ? "Efectivo" : "Transferencia bancaria";

  try {
    const { html, attachments: imgAttachments } = buildOrderHtml(order, {
      title: `Nuevo pedido #${order.id}`,
      subtitle: `Cliente: <strong>${esc(order.customerName)}</strong> (${esc(order.customerEmail)}) · Método: <strong>${methodLabel}</strong>`,
      footer: "Ingresá al panel de administración para gestionar este pedido.",
      type: "Pedido",
    });
    const pdfBuffer = await buildOrderPdf(order, "Pedido");

    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      // Antes: to: adminEmail,
      to: adminEmails,
      subject: `Nuevo pedido #${order.id} — ${order.customerName} (${methodLabel})`,
      html,
      attachments: [
        ...imgAttachments,
        { filename: `pedido-${order.id}.pdf`, content: pdfBuffer, contentType: "application/pdf" },
      ],
    });
    console.log(`[EMAIL] Notificación pedido #${order.id} enviada a: ${adminEmails.join(", ")}`);
  } catch (err) {
    console.error("[EMAIL ERROR]", err.message);
  }
}

// ─── Emails de cotizaciones ──────────────────────────────────────────────────

// Confirmación al cliente.
// opts.fromAdmin = true → la cotización la armó el vendedor desde el panel (venta manual), no la
// pidió el cliente: cambia los textos, porque "tu solicitud fue recibida" no aplica.
async function sendCotizacionToCustomer(order, opts = {}) {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Cotización #${order.id} a ${order.customerEmail}`);
    return;
  }

  try {
    const { html, attachments: imgAttachments } = buildOrderHtml(order, opts.fromAdmin ? {
      title: "Te preparamos tu cotización 📋",
      subtitle: "Preparamos esta cotización con los productos que consultaste, con precio y cantidades ya confirmados.",
      footer: "Podés verla y pagarla desde tu cuenta, en “Mis cotizaciones”. Si necesitás cambiar algo, escribinos. ¡Gracias por elegirnos!",
      type: "Cotización",
    } : {
      title: "¡Cotización recibida! 📋",
      subtitle: "Tu solicitud de cotización fue recibida correctamente. Revisaremos la disponibilidad de stock y te contactaremos para confirmar precio y entrega.",
      footer: "Nos comunicaremos a la brevedad para acordar el precio final y coordinar la entrega. ¡Gracias por elegirnos!",
      type: "Cotización",
    });
    const pdfBuffer = await buildOrderPdf(order, "Cotización");

    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      to: order.customerEmail,
      subject: opts.fromAdmin
        ? `Tu cotización #${order.id} — IGWT Store`
        : `Cotización #${order.id} recibida — IGWT Store`,
      html,
      attachments: [
        ...imgAttachments,
        { filename: `cotizacion-${order.id}.pdf`, content: pdfBuffer, contentType: "application/pdf" },
      ],
    });
    console.log(`[EMAIL] Cotización #${order.id} enviada a ${order.customerEmail}`);
  } catch (err) {
    console.error("[EMAIL ERROR]", err.message);
  }
}

// Notificación al admin de nueva cotización.
// opts.modificadaPorCliente = true → el cliente cambió cantidades, sacó o agregó productos desde su
// cuenta y la cotización volvió a "pendiente": hay que revisarla y aprobarla de nuevo.
async function sendCotizacionToAdmin(order, opts = {}) {
  // Antes: const adminEmail = process.env.ADMIN_EMAIL; if (!adminEmail) { ... }
  // Comentado: ídem sendOrderNotificationToAdmin, ahora la cotización va a varias casillas.
  const adminEmails = getAdminRecipients();
  if (adminEmails.length === 0) {
    console.log(`[EMAIL OMITIDO] Nueva cotización #${order.id} de ${order.customerName}`);
    return;
  }

  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Nueva cotización #${order.id} de ${order.customerName}`);
    return;
  }

  try {
    const { html, attachments: imgAttachments } = buildOrderHtml(order, opts.modificadaPorCliente ? {
      title: `Cotización #${order.id} modificada por el cliente`,
      subtitle: `<strong>${esc(order.customerName)}</strong> (${esc(order.customerEmail)}) cambió su cotización: quedó como se detalla abajo y volvió a estado pendiente para que la revises y la apruebes de nuevo.`,
      footer: "Entrá al panel → Cotizaciones para revisar precios y stock, y aprobarla otra vez.",
      type: "Cotización",
    } : {
      title: `Nueva cotización mayorista #${order.id}`,
      subtitle: `Cliente MAYORISTA: <strong>${esc(order.customerName)}</strong> (${esc(order.customerEmail)})${order.customerPhone ? ` · Tel: ${esc(order.customerPhone)}` : ""}`,
      footer: "Ingresá al panel de administración para contactar al cliente y gestionar la cotización.",
      type: "Cotización",
    });
    const pdfBuffer = await buildOrderPdf(order, "Cotización");

    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      // Antes: to: adminEmail,
      to: adminEmails,
      subject: `Nueva cotización mayorista #${order.id} — ${order.customerName}`,
      html,
      attachments: [
        ...imgAttachments,
        { filename: `cotizacion-${order.id}.pdf`, content: pdfBuffer, contentType: "application/pdf" },
      ],
    });
    console.log(`[EMAIL] Cotización #${order.id} notificada a: ${adminEmails.join(", ")}`);
  } catch (err) {
    console.error("[EMAIL ERROR]", err.message);
  }
}

// ─── Emails "A convenir" (minorista con algún ítem en USD) ──────────────────
// El pedido queda registrado pero el pago se coordina a mano — NUNCA se muestran datos
// bancarios acá (showBankDetails: false explícito), a diferencia de TRANSFERENCIA.

// Confirmación al cliente
async function sendACConvenirToCustomer(order) {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Pedido a convenir #${order.id} a ${order.customerEmail}`);
    return;
  }

  try {
    const { html, attachments: imgAttachments } = buildOrderHtml(order, {
      title: "¡Pedido recibido! Pago a coordinar 🤝",
      subtitle: "Tu pedido incluye artículos con precio en dólares, así que el pago se coordina directamente con nosotros.",
      footer: "Nos pondremos en contacto a la brevedad para coordinar el pago y la entrega. ¡Gracias por elegirnos!",
      type: "Pedido",
      showBankDetails: false,
    });
    const pdfBuffer = await buildOrderPdf(order, "Pedido", false);

    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      to: order.customerEmail,
      subject: `Pedido #${order.id} recibido — a coordinar pago — IGWT Store`,
      html,
      attachments: [
        ...imgAttachments,
        { filename: `pedido-${order.id}.pdf`, content: pdfBuffer, contentType: "application/pdf" },
      ],
    });
    console.log(`[EMAIL] Pedido a convenir #${order.id} enviado a ${order.customerEmail}`);
  } catch (err) {
    console.error("[EMAIL ERROR]", err.message);
  }
}

// Notificación al admin
async function sendACConvenirToAdmin(order) {
  // Antes: const adminEmail = process.env.ADMIN_EMAIL; if (!adminEmail) { ... }
  // Comentado: "a convenir" también es una compra, así que va a las mismas casillas.
  const adminEmails = getAdminRecipients();
  if (adminEmails.length === 0) {
    console.log(`[EMAIL OMITIDO] Nuevo pedido a convenir #${order.id} de ${order.customerName}`);
    return;
  }

  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Nuevo pedido a convenir #${order.id} de ${order.customerName}`);
    return;
  }

  try {
    const { html, attachments: imgAttachments } = buildOrderHtml(order, {
      title: `Nuevo pedido a convenir #${order.id}`,
      subtitle: `Cliente: <strong>${esc(order.customerName)}</strong> (${esc(order.customerEmail)}) · Tiene ítems en USD — hay que coordinar el pago manualmente.`,
      footer: "Ingresá al panel de administración para contactar al cliente y actualizar el método de pago.",
      type: "Pedido",
      showBankDetails: false,
    });
    const pdfBuffer = await buildOrderPdf(order, "Pedido", false);

    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      // Antes: to: adminEmail,
      to: adminEmails,
      subject: `Nuevo pedido a convenir #${order.id} — ${order.customerName}`,
      html,
      attachments: [
        ...imgAttachments,
        { filename: `pedido-${order.id}.pdf`, content: pdfBuffer, contentType: "application/pdf" },
      ],
    });
    console.log(`[EMAIL] Pedido a convenir #${order.id} notificado a: ${adminEmails.join(", ")}`);
  } catch (err) {
    console.error("[EMAIL ERROR]", err.message);
  }
}

// ─── Emails de Botón de Arrepentimiento ─────────────────────────────────────

// 1. Confirmación al cliente cuando envía la solicitud
async function sendReturnRequestConfirmation(toEmail, customerName, returnRequest) {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Confirmación devolución #${returnRequest.id} a ${toEmail}`);
    return;
  }

  const html = `
<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px;">
    <tr><td align="center">
      <table width="600" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.08);">

        <!-- Cabecera -->
        <tr>
          <td style="background:#1e293b;padding:24px 40px;">
            <p style="margin:0;font-size:22px;font-weight:700;color:#fff;">
              ⚡ IGWT Store
            </p>
          </td>
        </tr>

        <!-- Cuerpo -->
        <tr>
          <td style="padding:32px 40px;">
            <h2 style="margin:0 0 8px;color:#1e293b;font-size:20px;">Solicitud de devolución recibida ✅</h2>
            <p style="margin:0 0 20px;color:#475569;font-size:15px;">
              Hola <strong>${esc(customerName)}</strong>, recibimos tu solicitud de arrepentimiento.
            </p>
            <table width="100%" cellpadding="0" cellspacing="0"
                   style="background:#fffbeb;border-radius:10px;border-left:4px solid #f59e0b;margin-bottom:20px;">
              <tr><td style="padding:16px 20px;">
                <p style="margin:0 0 6px;font-size:11px;color:#b45309;font-weight:700;text-transform:uppercase;letter-spacing:1px;">
                  ⚠️ Condición importante
                </p>
                <p style="margin:0;font-size:14px;color:#78350f;line-height:1.6;">
                  Toda la mercadería debe encontrarse en el <strong>mismo estado en que la recibiste</strong>,
                  en perfecto estado y con su embalaje original. De lo contrario, la solicitud podrá ser rechazada.
                </p>
              </td></tr>
            </table>
            <p style="margin:0 0 8px;font-size:14px;color:#475569;"><strong>Tu motivo:</strong></p>
            <p style="margin:0 0 24px;font-size:14px;color:#1e293b;background:#f8fafc;padding:12px 16px;border-radius:8px;border:1px solid #e2e8f0;">
              ${esc(returnRequest.reason)}
            </p>
            <p style="margin:0;font-size:14px;color:#475569;line-height:1.6;">
              Revisaremos tu solicitud a la brevedad y te notificaremos por email con la resolución.
              El plazo legal de arrepentimiento es de <strong>10 días hábiles</strong> desde que recibiste el producto
              (Ley 24.240 — Defensa del Consumidor).
            </p>
          </td>
        </tr>

        <!-- Pie -->
        <tr>
          <td style="background:#f8fafc;padding:16px 40px;border-top:1px solid #e2e8f0;text-align:center;">
            <p style="margin:0;color:#94a3b8;font-size:11px;">© IGWT Store · Ante cualquier consulta respondé este email.</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body></html>`;

  try {
    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      to: toEmail,
      subject: `Solicitud de devolución recibida — IGWT Store`,
      html,
    });
    console.log(`[EMAIL] Confirmación devolución #${returnRequest.id} enviada a ${toEmail}`);
  } catch (err) {
    console.error("[EMAIL ERROR] sendReturnRequestConfirmation:", err.message);
  }
}

// 2. Aprobación: se envían las instrucciones de devolución
async function sendReturnRequestApproved(toEmail, customerName, returnRequest) {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Aprobación devolución #${returnRequest.id} a ${toEmail}`);
    return;
  }

  const html = `
<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px;">
    <tr><td align="center">
      <table width="600" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.08);">

        <tr>
          <td style="background:#1e293b;padding:24px 40px;">
            <p style="margin:0;font-size:22px;font-weight:700;color:#fff;">⚡ IGWT Store</p>
          </td>
        </tr>

        <tr>
          <td style="padding:32px 40px;">
            <h2 style="margin:0 0 8px;color:#15803d;font-size:20px;">✅ Solicitud de devolución aprobada</h2>
            <p style="margin:0 0 20px;color:#475569;font-size:15px;">
              Hola <strong>${esc(customerName)}</strong>, tu solicitud de devolución para el
              <strong>Pedido #${returnRequest.orderId}</strong> fue <strong>aprobada</strong>.
            </p>
            <table width="100%" cellpadding="0" cellspacing="0"
                   style="background:#f0fdf4;border-radius:10px;border-left:4px solid #22c55e;margin-bottom:20px;">
              <tr><td style="padding:16px 20px;">
                <p style="margin:0 0 8px;font-size:11px;color:#15803d;font-weight:700;text-transform:uppercase;letter-spacing:1px;">
                  📦 Instrucciones para enviar tu devolución
                </p>
                <p style="margin:0;font-size:14px;color:#166534;line-height:1.7;white-space:pre-line;">${esc(returnRequest.adminNotes)}</p>
              </td></tr>
            </table>
            <table width="100%" cellpadding="0" cellspacing="0"
                   style="background:#fffbeb;border-radius:10px;border-left:4px solid #f59e0b;margin-bottom:20px;">
              <tr><td style="padding:14px 20px;">
                <p style="margin:0;font-size:14px;color:#78350f;line-height:1.6;">
                  ⚠️ Recordá que <strong>toda la mercadería debe estar en el mismo estado en que la recibiste</strong>,
                  en perfecto estado y con su embalaje original.
                </p>
              </td></tr>
            </table>
            <p style="margin:0;font-size:14px;color:#475569;">
              Una vez que recibamos el paquete, procesaremos el reembolso correspondiente.
              Ante cualquier duda, respondé este email o contactanos por WhatsApp.
            </p>
          </td>
        </tr>

        <tr>
          <td style="background:#f8fafc;padding:16px 40px;border-top:1px solid #e2e8f0;text-align:center;">
            <p style="margin:0;color:#94a3b8;font-size:11px;">© IGWT Store · Gracias por tu paciencia.</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body></html>`;

  try {
    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      to: toEmail,
      subject: `Devolución aprobada — Pedido #${returnRequest.orderId} — IGWT Store`,
      html,
    });
    console.log(`[EMAIL] Aprobación devolución #${returnRequest.id} enviada a ${toEmail}`);
  } catch (err) {
    console.error("[EMAIL ERROR] sendReturnRequestApproved:", err.message);
  }
}

// 3. Rechazo: se informa el motivo
async function sendReturnRequestRejected(toEmail, customerName, returnRequest) {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Rechazo devolución #${returnRequest.id} a ${toEmail}`);
    return;
  }

  const html = `
<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px;">
    <tr><td align="center">
      <table width="600" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.08);">

        <tr>
          <td style="background:#1e293b;padding:24px 40px;">
            <p style="margin:0;font-size:22px;font-weight:700;color:#fff;">⚡ IGWT Store</p>
          </td>
        </tr>

        <tr>
          <td style="padding:32px 40px;">
            <h2 style="margin:0 0 8px;color:#dc2626;font-size:20px;">❌ Solicitud de devolución no aprobada</h2>
            <p style="margin:0 0 20px;color:#475569;font-size:15px;">
              Hola <strong>${esc(customerName)}</strong>, lamentablemente tu solicitud de devolución para el
              <strong>Pedido #${returnRequest.orderId}</strong> no pudo ser aprobada.
            </p>
            <table width="100%" cellpadding="0" cellspacing="0"
                   style="background:#fef2f2;border-radius:10px;border-left:4px solid #ef4444;margin-bottom:20px;">
              <tr><td style="padding:16px 20px;">
                <p style="margin:0 0 8px;font-size:11px;color:#b91c1c;font-weight:700;text-transform:uppercase;letter-spacing:1px;">
                  Motivo del rechazo
                </p>
                <p style="margin:0;font-size:14px;color:#7f1d1d;line-height:1.7;white-space:pre-line;">${esc(returnRequest.adminNotes)}</p>
              </td></tr>
            </table>
            <p style="margin:0;font-size:14px;color:#475569;">
              Si creés que se trata de un error o querés realizar una consulta adicional, respondé este email
              o contactanos por WhatsApp. Estamos para ayudarte.
            </p>
          </td>
        </tr>

        <tr>
          <td style="background:#f8fafc;padding:16px 40px;border-top:1px solid #e2e8f0;text-align:center;">
            <p style="margin:0;color:#94a3b8;font-size:11px;">© IGWT Store · Lamentamos los inconvenientes.</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body></html>`;

  try {
    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      to: toEmail,
      subject: `Devolución no aprobada — Pedido #${returnRequest.orderId} — IGWT Store`,
      html,
    });
    console.log(`[EMAIL] Rechazo devolución #${returnRequest.id} enviada a ${toEmail}`);
  } catch (err) {
    console.error("[EMAIL ERROR] sendReturnRequestRejected:", err.message);
  }
}

// ─── Notificaciones de cambio de estado de pedido ───────────────────────────

// Helper que genera el HTML base para notificaciones de estado (sin tabla de productos)
function buildStatusNotifHtml({ orderId, title, subtitle, bodyHtml, footerNote }) {
  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:32px 0;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">

        <!-- Header -->
        <tr>
          <td style="background:#1e293b;padding:28px 40px;text-align:center;">
            <p style="margin:0;color:#94a3b8;font-size:12px;letter-spacing:2px;text-transform:uppercase;">IGWT Store</p>
            <h1 style="margin:6px 0 0;color:#ffffff;font-size:22px;font-weight:700;">${title}</h1>
            <p style="margin:4px 0 0;color:#64748b;font-size:13px;">Pedido #${orderId}</p>
          </td>
        </tr>

        <!-- Subtitulo -->
        <tr>
          <td style="padding:24px 40px 0;text-align:center;">
            <p style="margin:0;color:#475569;font-size:15px;line-height:1.6;">${subtitle}</p>
          </td>
        </tr>

        <!-- Cuerpo -->
        <tr>
          <td style="padding:20px 40px;">
            ${bodyHtml}
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="padding:0 40px 32px;text-align:center;">
            <p style="margin:0;color:#94a3b8;font-size:11px;line-height:1.6;">${footerNote}</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

// Notificación de cambio de estado de PAGO (APPROVED / REJECTED / CANCELLED)
// No se envía para cotizaciones — esas tienen su propio flujo de emails.
async function sendOrderPaymentStatusEmail(order, newStatus) {
  if (!order.customerEmail) return;
  // Cotizaciones tienen emails propios (approveCotizacion / publishCotizacion)
  if (order.paymentMethod === "COTIZACION") return;

  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Estado pago pedido #${order.id} → ${newStatus}`);
    return;
  }

  const configs = {
    APPROVED: {
      subject: `✅ Pago confirmado — Pedido #${order.id}`,
      title:   "¡Pago confirmado!",
      subtitle: `Hola ${esc(order.customerName)}, confirmamos el pago de tu pedido.`,
      color:   "#16a34a",
      icon:    "✅",
      message: "Tu pedido está confirmado y en breve comenzamos a prepararlo. Te avisaremos cuando esté listo.",
    },
    REJECTED: {
      subject: `❌ Pedido rechazado — #${order.id}`,
      title:   "Pedido rechazado",
      subtitle: `Hola ${esc(order.customerName)}, lamentamos informarte que tu pedido fue rechazado.`,
      color:   "#dc2626",
      icon:    "❌",
      message: "Si tenés alguna consulta o creés que se trata de un error, por favor contactanos respondiendo este email.",
    },
    CANCELLED: {
      subject: `🚫 Pedido cancelado — #${order.id}`,
      title:   "Pedido cancelado",
      subtitle: `Hola ${esc(order.customerName)}, tu pedido fue cancelado.`,
      color:   "#64748b",
      icon:    "🚫",
      message: "Si cancelaste por error o necesitás hacer un nuevo pedido, podés volver a la tienda en cualquier momento.",
    },
  };

  const cfg = configs[newStatus];
  if (!cfg) return; // PENDING y QUOTE_APPROVED no generan email desde acá

  const bodyHtml = `
    <div style="background:${cfg.color}10;border:1px solid ${cfg.color}30;border-radius:12px;padding:20px;text-align:center;">
      <p style="margin:0 0 8px;font-size:28px;">${cfg.icon}</p>
      <p style="margin:0;color:#1e293b;font-size:15px;line-height:1.6;">${cfg.message}</p>
    </div>`;

  const footerNote = `Podés consultar el estado de tus pedidos iniciando sesión en la tienda.<br>
    Si tenés alguna duda, escribinos a <a href="mailto:info@lsmarket.com.ar" style="color:#3b82f6;">info@lsmarket.com.ar</a>`;

  const html = buildStatusNotifHtml({
    orderId:  order.id,
    title:    cfg.title,
    subtitle: cfg.subtitle,
    bodyHtml,
    footerNote,
  });

  try {
    await transporter.sendMail({
      from:    `"IGWT Store" <${process.env.SMTP_USER}>`,
      to:      order.customerEmail,
      subject: cfg.subject,
      html,
    });
    console.log(`[EMAIL] Estado pago ${newStatus} enviado a ${order.customerEmail} (pedido #${order.id})`);
  } catch (err) {
    console.error("[EMAIL ERROR] sendOrderPaymentStatusEmail:", err.message);
  }
}

// Notificación de cambio de estado logístico (EN_PREPARACION / ENVIADO / ENTREGADO)
// shippingMethod determina si mostrar "listo para retirar" o "en camino"
async function sendOrderFulfillmentEmail(order, newFulfillmentStatus) {
  if (!order.customerEmail) return;

  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Fulfillment pedido #${order.id} → ${newFulfillmentStatus}`);
    return;
  }

  // Antes: order.shippingMethod !== "ENVIO" — a un pedido por correo le decía "listo para retirar"
  const isRetiro = (order.shippingMethod || "RETIRO") === "RETIRO";
  const onTheWay = order.shippingMethod === "MOTO"
    ? "Tu pedido salió en moto y llega a la dirección que nos pasaste."
    : order.shippingMethod === "CORREO_ARGENTINO"
    ? `Tu pedido fue despachado por correo.${order.trackingNumber ? ` Número de seguimiento: <strong>${esc(order.trackingNumber)}</strong>.` : " Te pasamos el número de seguimiento apenas lo tengamos."}`
    : "Tu pedido ya está en camino. Te contactaremos para coordinar la entrega.";

  const configs = {
    EN_PREPARACION: {
      subject: `🔧 Tu pedido está en preparación — #${order.id}`,
      title:   "En preparación",
      subtitle: `Hola ${esc(order.customerName)}, tu pedido ya está siendo preparado.`,
      color:   "#d97706",
      icon:    "🔧",
      message: "Estamos preparando tu pedido con cuidado. Te avisaremos cuando esté " + (isRetiro ? "listo para retirar." : "en camino."),
    },
    ENVIADO: isRetiro ? {
      subject: `📦 Tu pedido está listo para retirar — #${order.id}`,
      title:   "¡Pedido listo!",
      subtitle: `Hola ${esc(order.customerName)}, tu pedido está listo para retirar.`,
      color:   "#2563eb",
      icon:    "📦",
      message: "Podés pasar a retirar tu pedido por nuestro local: <strong>Av. La Plata 744 Timbre 3, CABA</strong>.<br>Coordinamos el horario por WhatsApp al <strong>+54 11 5039-5166</strong>.",
    } : {
      subject: `🚚 Tu pedido está en camino — #${order.id}`,
      title:   "¡En camino!",
      subtitle: `Hola ${esc(order.customerName)}, tu pedido fue despachado.`,
      color:   "#2563eb",
      icon:    "🚚",
      message: onTheWay,
    },
    ENTREGADO: {
      subject: `✅ Pedido entregado — #${order.id}`,
      title:   "¡Pedido entregado!",
      subtitle: `Hola ${esc(order.customerName)}, tu pedido fue entregado. ¡Gracias por tu compra!`,
      color:   "#16a34a",
      icon:    "✅",
      message: "Esperamos que estés muy conforme con tu compra. Si tenés algún inconveniente con el producto, no dudes en contactarnos.",
    },
  };

  const cfg = configs[newFulfillmentStatus];
  if (!cfg) return; // PENDIENTE no genera email

  const bodyHtml = `
    <div style="background:${cfg.color}10;border:1px solid ${cfg.color}30;border-radius:12px;padding:20px;text-align:center;">
      <p style="margin:0 0 8px;font-size:28px;">${cfg.icon}</p>
      <p style="margin:0;color:#1e293b;font-size:15px;line-height:1.6;">${cfg.message}</p>
    </div>`;

  const footerNote = `Podés consultar el estado de tus pedidos iniciando sesión en la tienda.<br>
    Si tenés alguna duda, escribinos a <a href="mailto:info@lsmarket.com.ar" style="color:#3b82f6;">info@lsmarket.com.ar</a>`;

  const html = buildStatusNotifHtml({
    orderId:  order.id,
    title:    cfg.title,
    subtitle: cfg.subtitle,
    bodyHtml,
    footerNote,
  });

  try {
    await transporter.sendMail({
      from:    `"IGWT Store" <${process.env.SMTP_USER}>`,
      to:      order.customerEmail,
      subject: cfg.subject,
      html,
    });
    console.log(`[EMAIL] Fulfillment ${newFulfillmentStatus} enviado a ${order.customerEmail} (pedido #${order.id})`);
  } catch (err) {
    console.error("[EMAIL ERROR] sendOrderFulfillmentEmail:", err.message);
  }
}

// ─── Email de carrito abandonado ────────────────────────────────────────────

// unsubscribe: { page, oneClick } (ver unsubscribeUrls en broadcast.service.js) — lo manda el recordatorio
// automático (M5): link de baja de las promociones en el pie + header List-Unsubscribe. El botón manual
// del panel no lo manda (es un mensaje del vendedor a ese cliente).
// Devuelve true si se mandó (el recordatorio automático solo marca el carrito como avisado en ese caso).
// Antes no devolvía nada.
async function sendAbandonedCartEmail(customer, cartItems, { couponCode, couponDescription, storeUrl, unsubscribe } = {}) {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Carrito abandonado para ${customer.email}`);
    return false;
  }

  const baseUrl = storeUrl || process.env.FRONTEND_URL || "http://localhost:3000";
  // ?recordatorio=1 (25/11/2026): si el cliente lo abre sin sesión iniciada, el carrito le muestra "tu carrito
  // está guardado en tu cuenta, iniciá sesión" en vez de un carrito vacío. Antes: `${baseUrl}/carrito`
  const url = `${baseUrl}/carrito?recordatorio=1`;
  const attachments = [];

  const rowsHtml = cartItems.map((item, idx) => {
    const imgPath = item.image ? resolveImagePath(item.image) : null;
    const bg = idx % 2 === 0 ? "#f8fafc" : "#ffffff";
    let imgCell;
    if (imgPath) {
      const cid = `cart-img-${idx}@igwt`;
      attachments.push({ filename: path.basename(imgPath), path: imgPath, cid, contentType: imageMime(imgPath) });
      imgCell = `<img src="cid:${cid}" width="48" height="48" style="border-radius:6px;object-fit:cover;display:block;">`;
    } else {
      imgCell = `<div style="width:48px;height:48px;background:#e2e8f0;border-radius:6px;text-align:center;line-height:48px;font-size:20px;">📦</div>`;
    }
    const variantHtml = item.variantLabel
      ? `<p style="margin:2px 0 0;font-size:11px;color:#94a3b8;">${esc(item.variantLabel)}</p>`
      : "";
    return `
      <tr style="background:${bg};">
        <td style="padding:8px 12px;">${imgCell}</td>
        <td style="padding:10px 12px;">
          <p style="margin:0;font-weight:600;color:#1e293b;font-size:13px;">${esc(item.name)}</p>
          ${variantHtml}
        </td>
        <td style="padding:10px 12px;color:#475569;font-size:13px;text-align:right;">${formatMoney(item.price, item.currency)}</td>
        <td style="padding:10px 12px;color:#475569;font-size:13px;text-align:center;">${item.quantity}</td>
        <td style="padding:10px 12px;font-weight:700;color:#1e293b;font-size:13px;text-align:right;">${formatMoney(item.price * item.quantity, item.currency)}</td>
      </tr>`;
  }).join("");

  const total = cartItems.reduce((sum, i) => sum + i.price * i.quantity, 0);

  const couponBlock = couponCode ? `
    <tr>
      <td style="padding:0 40px 24px;">
        <table width="100%" cellpadding="0" cellspacing="0"
               style="background:#fffbeb;border-radius:10px;border-left:4px solid #f59e0b;">
          <tr><td style="padding:16px 20px;">
            <p style="margin:0 0 6px;font-size:11px;color:#b45309;font-weight:700;text-transform:uppercase;letter-spacing:1px;">
              🎁 Tu cupón de descuento exclusivo
            </p>
            <p style="margin:0 0 8px;font-size:22px;font-weight:800;color:#92400e;letter-spacing:3px;font-family:monospace;">
              ${esc(couponCode)}
            </p>
            ${couponDescription ? `<p style="margin:0;font-size:13px;color:#78350f;">${esc(couponDescription)}</p>` : ""}
            <p style="margin:6px 0 0;font-size:12px;color:#b45309;">Usá este código al finalizar tu compra.</p>
          </td></tr>
        </table>
      </td>
    </tr>` : "";

  const html = `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:32px 0;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">

        <!-- Header -->
        <tr>
          <td style="background:#1e293b;padding:28px 40px;text-align:center;">
            <p style="margin:0;color:#94a3b8;font-size:12px;letter-spacing:2px;text-transform:uppercase;">IGWT Store</p>
            <h1 style="margin:6px 0 0;color:#ffffff;font-size:22px;font-weight:700;">¿Olvidaste algo? 🛒</h1>
            <p style="margin:4px 0 0;color:#64748b;font-size:13px;">Tu carrito te está esperando</p>
          </td>
        </tr>

        <!-- Saludo -->
        <tr>
          <td style="padding:28px 40px 16px;">
            <p style="margin:0;color:#334155;font-size:15px;">Hola <strong>${esc(customer.name)}</strong>,</p>
            <p style="margin:8px 0 0;color:#64748b;font-size:14px;">
              Notamos que dejaste productos en tu carrito. ¡Todavía están disponibles para vos!
            </p>
          </td>
        </tr>

        <!-- Tabla de items -->
        <tr>
          <td style="padding:0 40px 8px;">
            <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;border-radius:10px;overflow:hidden;">
              <thead>
                <tr style="background:#1e293b;">
                  <th style="padding:10px 12px;color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:1px;width:60px;"></th>
                  <th style="padding:10px 12px;color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:1px;text-align:left;font-weight:600;">Producto</th>
                  <th style="padding:10px 12px;color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:1px;text-align:right;font-weight:600;">Precio</th>
                  <th style="padding:10px 12px;color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:1px;text-align:center;font-weight:600;">Cant.</th>
                  <th style="padding:10px 12px;color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:1px;text-align:right;font-weight:600;">Subtotal</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
              <tfoot>
                <tr style="background:#3b82f6;">
                  <td colspan="4" style="padding:12px 16px;color:#ffffff;font-weight:700;font-size:14px;">TOTAL</td>
                  <td style="padding:12px 16px;color:#ffffff;font-weight:700;font-size:15px;text-align:right;">${formatARS(total)}</td>
                </tr>
              </tfoot>
            </table>
          </td>
        </tr>

        ${couponBlock}

        <!-- CTA -->
        <tr>
          <td style="padding:${couponCode ? "8px" : "24px"} 40px 32px;text-align:center;">
            <a href="${url}" style="display:inline-block;background:#22c55e;color:#ffffff;font-weight:700;font-size:15px;padding:14px 36px;border-radius:12px;text-decoration:none;letter-spacing:0.5px;">
              Ir a mi carrito →
            </a>
          </td>
        </tr>

        <!-- Pie -->
        <tr>
          <td style="background:#f8fafc;padding:16px 40px;border-top:1px solid #e2e8f0;text-align:center;">
            <p style="margin:0;color:#94a3b8;font-size:11px;">© IGWT Store · Gracias por elegirnos</p>
            ${unsubscribe ? `<p style="margin:6px 0 0;font-size:11px;"><a href="${esc(unsubscribe.page)}" style="color:#94a3b8;">No quiero recibir más avisos ni promociones</a></p>` : ""}
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  try {
    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      to: customer.email,
      subject: `¿Olvidaste algo? Tu carrito te está esperando 🛒`,
      html,
      attachments,
      ...(unsubscribe ? { headers: { "List-Unsubscribe": `<${unsubscribe.oneClick}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } } : {}),
    });
    console.log(`[EMAIL] Recordatorio carrito enviado a ${customer.email}`);
    return true;
  } catch (err) {
    console.error("[EMAIL ERROR] sendAbandonedCartEmail:", err.message);
    return false;
  }
}

// ─── Aviso técnico de errores de producción ──────────────────────────────────
// Ver services/errorAlerts.service.js. Texto plano, a ALERT_EMAIL o, si no está, a ADMIN_EMAIL; no va
// a la lista de casillas de pedidos y cotizaciones.
async function sendErrorAlert(subject, text) {
  const to = process.env.ALERT_EMAIL || process.env.ADMIN_EMAIL;
  const transporter = createTransporter();
  if (!to || !transporter) return;
  await transporter.sendMail({ from: `"IGWT Store" <${process.env.SMTP_USER}>`, to, subject, text });
}

// ─── Email de reset de contraseña ────────────────────────────────────────────

// opts.cuentaNueva = true → la cuenta se la creó el vendedor al armarle una cotización, así que el
// cliente nunca tuvo contraseña: el mail lo invita a crearla, no a "restablecerla".
async function sendPasswordResetEmail(customer, resetUrl, opts = {}) {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`[EMAIL OMITIDO - SMTP no configurado] Reset password para ${customer.email}`);
    return;
  }
  try {
    const html = `
<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0f172a;font-family:Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0f172a;padding:40px 0">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#1e293b;border-radius:16px;overflow:hidden;max-width:560px;width:100%">
        <tr><td style="background:#1e293b;padding:32px 40px 24px;border-bottom:1px solid #334155;text-align:center">
          <span style="font-size:22px;font-weight:900;color:#ffffff">&#9889; IGWT Store</span>
        </td></tr>
        <tr><td style="padding:36px 40px">
          <h2 style="color:#f1f5f9;font-size:20px;margin:0 0 12px">${opts.cuentaNueva ? "Activ&#225; tu cuenta" : "Restablecer contrase&#241;a"}</h2>
          <p style="color:#94a3b8;font-size:15px;line-height:1.6;margin:0 0 8px">Hola <strong style="color:#e2e8f0">${esc(customer.name)}</strong>,</p>
          <p style="color:#94a3b8;font-size:15px;line-height:1.6;margin:0 0 28px">${opts.cuentaNueva
            ? "Te creamos una cuenta en IGWT Store para que puedas ver tu cotizaci&#243;n, modificarla y pagarla cuando quieras. Eleg&#237; tu contrase&#241;a con el bot&#243;n de abajo:"
            : "Recibimos una solicitud para restablecer la contrase&#241;a de tu cuenta. Hac&#233; click en el bot&#243;n de abajo para crear una nueva:"}</p>
          <table cellpadding="0" cellspacing="0" style="margin:0 auto 28px">
            <tr><td align="center" style="background:#16a34a;border-radius:10px">
              <a href="${resetUrl}" style="display:inline-block;padding:14px 36px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none">${opts.cuentaNueva ? "Crear mi contrase&#241;a" : "Resetear mi contrase&#241;a"} &#8594;</a>
            </td></tr>
          </table>
          <p style="color:#64748b;font-size:13px;line-height:1.6;margin:0 0 8px">&#9200; Este enlace expira en <strong style="color:#94a3b8">${opts.cuentaNueva ? "7 d&#237;as" : "1 hora"}</strong>.</p>
          <p style="color:#64748b;font-size:13px;line-height:1.6;margin:0">${opts.cuentaNueva
            ? "Si te parece un error, escribinos y lo vemos."
            : "Si no solicitaste este cambio, pod&#233;s ignorar este email. Tu contrase&#241;a actual sigue siendo la misma."}</p>
        </td></tr>
        <tr><td style="background:#0f172a;padding:20px 40px;text-align:center">
          <p style="color:#475569;font-size:12px;margin:0">&#169; ${new Date().getFullYear()} IGWT Store &#8212; Este es un email autom&#225;tico, no respond&#225;s a este mensaje.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
    await transporter.sendMail({
      from: `"IGWT Store" <${process.env.SMTP_USER}>`,
      to: customer.email,
      subject: opts.cuentaNueva ? "Activá tu cuenta — IGWT Store" : "Restablecer contraseña — IGWT Store",
      html,
    });
    console.log(`[EMAIL] Reset password enviado a ${customer.email}`);
  } catch (err) {
    console.error("[EMAIL ERROR] sendPasswordResetEmail:", err.message);
  }
}

// ---------------------------------------------------------------------------
// EMAIL DE RESTOCK PARA MAYORISTAS
// Se envía desde el cron job cuando el cliente lleva X días sin comprar.
// Incluye link de desuscripción (opt-out) al pie.
// ---------------------------------------------------------------------------
// Devuelve true si salió y false si el SMTP no está configurado; si el envío falla, tira error. Antes
// devolvía undefined en los dos casos y el cron marcaba como enviado un email que nunca salió (01/12/2026).
async function sendMayoristaRestockEmail(customer, unsubscribeUrl) {
  try {
    const transporter = createTransporter();
    if (!transporter) return false;

    const storeName = process.env.STORE_NAME || "IGWT Store";
    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
    const catalogUrl = `${frontendUrl}/catalogo`;

    const html = `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0f172a;font-family:'Helvetica Neue',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0f172a;padding:40px 20px">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#1e293b;border-radius:12px;overflow:hidden;max-width:600px;width:100%">
        <!-- Header -->
        <tr><td style="background:#1e293b;padding:32px 40px 20px;text-align:center;border-bottom:1px solid #334155">
          <h1 style="color:#22c55e;margin:0;font-size:28px;letter-spacing:-0.5px">${storeName}</h1>
        </td></tr>
        <!-- Body -->
        <tr><td style="padding:36px 40px">
          <p style="color:#cbd5e1;font-size:16px;margin:0 0 12px">Hola <strong style="color:#f1f5f9">${esc(customer.name)}</strong>,</p>
          <p style="color:#cbd5e1;font-size:16px;line-height:1.6;margin:0 0 24px">
            Hace un tiempo que no hacés un pedido. ¡Tus clientes te están esperando!<br>
            Es hora de reestockearte y tener todo listo.
          </p>
          <div style="text-align:center;margin:32px 0">
            <a href="${catalogUrl}" style="display:inline-block;background:#22c55e;color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-weight:700;font-size:16px;letter-spacing:0.3px">Ver catálogo mayorista</a>
          </div>
          <p style="color:#94a3b8;font-size:14px;line-height:1.5;margin:0">
            Si tenés alguna consulta o querés hacer un pedido especial, respondé este email o contactanos por WhatsApp.
          </p>
        </td></tr>
        <!-- Footer -->
        <tr><td style="background:#0f172a;padding:20px 40px;text-align:center;border-top:1px solid #334155">
          <p style="color:#475569;font-size:12px;margin:0 0 8px">&#169; ${new Date().getFullYear()} ${storeName} &#8212; Este es un email automático.</p>
          <p style="color:#475569;font-size:11px;margin:0">
            <a href="${unsubscribeUrl}" style="color:#64748b;text-decoration:underline">No quiero recibir más recordatorios de este tipo</a>
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

    await transporter.sendMail({
      from: `"${storeName}" <${process.env.SMTP_USER}>`,
      to: customer.email,
      subject: `¡Es hora de reestockearte, ${customer.name}!`,
      html,
    });
    console.log(`[EMAIL] Restock email enviado a ${customer.email}`);
    return true;
  } catch (err) {
    console.error("[EMAIL ERROR] sendMayoristaRestockEmail:", err.message);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// EMAIL DE RECOMENDACIONES SEMANALES PARA MINORISTAS
// Se envía cada lunes con 4 productos relacionados a la última compra.
// ---------------------------------------------------------------------------
// unsubscribeUrl: link para darse de baja de los emails promocionales (ver broadcast.service.js).
// Antes este email no tenía forma de darse de baja.
// Devuelve true si salió y false sin SMTP configurado (ver sendMayoristaRestockEmail)
async function sendMinoristaRecommendationEmail(customer, products, unsubscribeUrl = "") {
  try {
    const transporter = createTransporter();
    if (!transporter) return false;

    const storeName = process.env.STORE_NAME || "IGWT Store";
    const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";

    // Cada card: imagen, nombre, precio (con tachado si hay oferta), badge OFERTA, botón "Ver"
    // Linkea a la página individual del producto, no al catálogo genérico
    // Renderizado en grilla 2x2 (más legible en mobile que 1x4)
    const buildCard = (p) => {
      const hasSale = p.salePrice && p.salePrice < p.price;
      const finalPrice = hasSale ? p.salePrice : (p.price ?? 0);
      const imageUrl = p.images?.[0]
        ? p.images[0].startsWith("http")
          ? p.images[0]
          : `${process.env.BACKEND_URL || "http://localhost:4000"}${p.images[0]}`
        : null;
      const productUrl = `${frontendUrl}/producto/${p.id}`;
      const discountPct = hasSale ? Math.round(((p.price - p.salePrice) / p.price) * 100) : 0;

      // HTML del bloque de precio: si hay oferta muestra ambos, si no muestra solo uno
      // pero ocupando el mismo espacio visual. Va dentro de una celda de altura fija.
      const priceBlockHtml = hasSale
        ? `<div style="font-size:12px;line-height:1.4;color:#64748b;text-decoration:line-through">${formatARS(p.price)}</div>
           <div style="font-size:16px;line-height:1.4;color:#ef4444;font-weight:800">${formatARS(finalPrice)}</div>`
        : `<div style="font-size:16px;line-height:1.4;color:#22c55e;font-weight:800;padding-top:18px">${formatARS(finalPrice)}</div>`;

      // Card con altura TOTAL fija (290px) usando el atributo HTML height en cada <td>.
      // Estructura: imagen (140px) + contenido (150px). Dentro del contenido, una tabla anidada
      // con dos filas: arriba título+precio (valign top), abajo botón (valign bottom).
      // Resultado: el botón siempre queda anclado al fondo, sin importar cuánto contenido haya arriba.
      return `
        <td width="25%" valign="top" style="padding:5px">
          <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#0f172a;border:1px solid #334155;border-radius:10px;overflow:hidden">
            <!-- Imagen 140px -->
            <tr><td height="140" valign="top" style="height:140px;position:relative;padding:0;line-height:0">
              <a href="${productUrl}" style="text-decoration:none;display:block">
                ${imageUrl
                  ? `<img src="${imageUrl}" alt="${esc(p.name)}" width="100%" height="140" style="display:block;width:100%;height:140px;object-fit:cover;background:#1e293b;border:0">`
                  : `<div style="height:140px;background:#1e293b;text-align:center;line-height:140px;color:#475569;font-size:32px">📦</div>`}
                ${hasSale ? `<div style="position:absolute;top:8px;left:8px;background:#ef4444;color:#fff;font-size:10px;font-weight:800;padding:3px 7px;border-radius:6px;letter-spacing:0.3px">-${discountPct}%</div>` : ""}
              </a>
            </td></tr>
            <!-- Contenido con altura fija 150px — tabla anidada con título arriba y botón abajo -->
            <tr><td height="150" valign="top" style="height:150px;padding:0">
              <table width="100%" height="150" cellpadding="0" cellspacing="0" border="0" style="height:150px">
                <!-- Fila superior: título + precio, alineado al tope -->
                <tr><td valign="top" style="padding:10px 11px 0">
                  <a href="${productUrl}" style="text-decoration:none">
                    <div style="color:#f1f5f9;font-size:13px;font-weight:600;line-height:1.3;height:34px;overflow:hidden;margin-bottom:6px">${esc(p.name)}</div>
                  </a>
                  ${priceBlockHtml}
                </td></tr>
                <!-- Fila inferior: botón anclado al fondo con valign bottom -->
                <tr><td valign="bottom" height="40" style="padding:0 11px 11px;height:40px">
                  <a href="${productUrl}" style="display:block;background:#22c55e;color:#fff;text-decoration:none;text-align:center;padding:7px 0;border-radius:6px;font-weight:700;font-size:12px;line-height:1.2">Ver</a>
                </td></tr>
              </table>
            </td></tr>
          </table>
        </td>`;
    };

    // 4 cards en una sola fila (1×4) — ancho ajustado para que entren bien
    const cards = products.slice(0, 4).map(buildCard);
    // Padear con celdas vacías si hay menos de 4 productos
    while (cards.length < 4) cards.push('<td width="25%"></td>');
    const productCards = `<tr>${cards.join("")}</tr>`;

    // Preheader: texto que aparece en la bandeja de entrada antes de abrir el email
    const preheader = `Seleccionamos ${products.length} productos pensando en vos — entrá a verlos.`;

    const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${storeName}</title>
</head>
<body style="margin:0;padding:0;background:#0f172a;font-family:'Helvetica Neue',Arial,sans-serif">
  <!-- Preheader oculto: aparece en la bandeja antes de abrir -->
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${preheader}</div>

  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0f172a;padding:32px 16px">
    <tr><td align="center">
      <table width="800" cellpadding="0" cellspacing="0" style="background:#1e293b;border-radius:14px;overflow:hidden;max-width:800px;width:100%;box-shadow:0 10px 30px rgba(0,0,0,0.3)">
        <!-- Header con gradiente -->
        <tr><td style="background:linear-gradient(135deg,#0f172a 0%,#1e293b 100%);padding:36px 40px 28px;text-align:center;border-bottom:2px solid #22c55e">
          <h1 style="color:#22c55e;margin:0 0 6px;font-size:30px;font-weight:800;letter-spacing:-0.5px">${storeName}</h1>
          <p style="color:#64748b;font-size:13px;margin:0;letter-spacing:0.5px;text-transform:uppercase;font-weight:600">Recomendaciones para vos</p>
        </td></tr>

        <!-- Body -->
        <tr><td style="padding:36px 32px 16px">
          <p style="color:#f1f5f9;font-size:18px;font-weight:600;margin:0 0 6px">¡Hola ${esc(customer.name)}! 👋</p>
          <p style="color:#cbd5e1;font-size:15px;line-height:1.6;margin:0 0 28px">
            Seleccionamos estos productos para vos basados en tu última compra. Algunos están en oferta — ¡aprovechá!
          </p>

          <!-- Grilla de cards 2x2 -->
          <table width="100%" cellpadding="0" cellspacing="0">
            ${productCards}
          </table>

          <!-- CTA principal -->
          <div style="text-align:center;margin:32px 0 8px">
            <a href="${frontendUrl}/catalogo" style="display:inline-block;background:#22c55e;color:#fff;text-decoration:none;padding:15px 40px;border-radius:10px;font-weight:700;font-size:15px;letter-spacing:0.3px">Ver todo el catálogo →</a>
          </div>
        </td></tr>

        <!-- Footer -->
        <tr><td style="background:#0f172a;padding:24px 40px;text-align:center;border-top:1px solid #334155">
          <p style="color:#64748b;font-size:12px;line-height:1.6;margin:0 0 4px">¿Tenés alguna pregunta? Respondé este email y te ayudamos.</p>
          <p style="color:#475569;font-size:11px;margin:8px 0 0">&#169; ${new Date().getFullYear()} ${storeName} &#8212; Email automático, no respondas a este mensaje.</p>
          ${unsubscribeUrl ? `<p style="color:#475569;font-size:11px;margin:6px 0 0"><a href="${unsubscribeUrl}" style="color:#64748b;text-decoration:underline">No quiero recibir más ofertas ni novedades</a></p>` : ""}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

    await transporter.sendMail({
      from: `"${storeName}" <${process.env.SMTP_USER}>`,
      to: customer.email,
      subject: `Productos que te pueden interesar — ${storeName}`,
      html,
      ...(unsubscribeUrl ? { headers: { "List-Unsubscribe": `<${unsubscribeUrl}>` } } : {}),
    });
    console.log(`[EMAIL] Recomendaciones enviadas a ${customer.email}`);
    return true;
  } catch (err) {
    console.error("[EMAIL ERROR] sendMinoristaRecommendationEmail:", err.message);
    throw err;
  }
}

module.exports = {
  sendMayoristaRequestEmail,
  sendMayoristaApprovedEmail,
  sendMayoristaRejectedEmail,
  sendOrderConfirmationToCustomer,
  sendOrderNotificationToAdmin,
  sendCotizacionToCustomer,
  sendCotizacionToAdmin,
  sendACConvenirToCustomer,
  sendACConvenirToAdmin,
  sendReturnRequestConfirmation,
  sendReturnRequestApproved,
  sendReturnRequestRejected,
  sendOrderPaymentStatusEmail,
  sendOrderFulfillmentEmail,
  sendAbandonedCartEmail,
  sendPasswordResetEmail,
  sendMayoristaRestockEmail,
  sendMinoristaRecommendationEmail,
  createBulkTransporter,
  sendErrorAlert,
};
