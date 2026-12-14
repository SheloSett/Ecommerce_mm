import { useState, useEffect, useRef, useCallback } from "react";
import { useParams, useNavigate } from "react-router-dom";
import AdminLayout from "../../components/AdminLayout";
import PrintPricesModal from "../../components/admin/PrintPricesModal";
import ShippingLabelModal from "../../components/admin/ShippingLabelModal";
import { labelFromOrder } from "../../utils/shippingLabel";
import { ordersApi, productsApi, shippingApi, suppliersApi, shippingLabelsApi, getImageUrl } from "../../services/api";
import { ORDER_ITEM_SORTS, sortOrderItems, itemSupplier, itemSku, loadOrderItemSort, saveOrderItemSort } from "../../utils/orderItemSort";
import { formatPrice as formatPriceWithCurrency } from "../../utils/formatPrice";
// promoLabel: nombre del descuento por monto del pedido ("Black Friday (10%)")
// Antes: import { getOrderTotals, profitFromTotals } from "../../utils/orderTotals";
import { getOrderTotals, profitFromTotals, promoLabel } from "../../utils/orderTotals";
import { costoSobrePrecio } from "../../utils/costCheck";
import { deliveryAddressOf, formatDeliveryDate, shippingAddressLines } from "../../utils/shipping";
import { priceParts } from "../../utils/productPrice";
// Descuento por monto (Black Friday): casilla "Aplicar promo" de "Modificar pedido"
// Antes: import { useCartPromos } from "../../hooks/useCartPromos"; (si fallaba, la casilla no aparecía)
import { useCartPromosState } from "../../hooks/useCartPromos";
// 01/12/2026: un pedido que falla se avisa con Reintentar en vez de verse como "no hay"
import LoadErrorRetry from "../../components/admin/LoadErrorRetry";
import { promoAppliesTo, promoForCustomer, promoTierFor, promoBaseAmount } from "../../utils/cartPromo";
import toast from "react-hot-toast";
import { photoSizeCss, photoSizeControlsHtml, PHOTO_SIZE_KEYS } from "../../utils/printPhotoSize";
import { locationCss, locationControlsHtml, LOCATION_KEYS } from "../../utils/printLocation";
// Datos del pedido en la hoja de impresión: escapados (el cliente escribe nombre, teléfono y nota)
import { escapeHtml as esc } from "../../utils/escapeHtml";
import { localDay, localTime } from "../../utils/localDate";

const STATUS_CONFIG = {
  PENDING:        { label: "Pendiente",            color: "bg-yellow-500 text-white",  icon: "⏳" },
  QUOTE_APPROVED: { label: "Aprobada (sin pagar)", color: "bg-teal-600 text-white",   icon: "💳" },
  // PAYMENT_REVIEW faltaba en este archivo (sí estaba en AdminOrders.jsx y en el enum del schema).
  // Traía dos problemas: no aparecía como opción en el selector de estado, y —peor— como el lookup
  // es `STATUS_CONFIG[order.status] || STATUS_CONFIG.PENDING`, un pedido en revisión de pago se
  // mostraba en el detalle con la chapa amarilla de "Pendiente". Mismo label/color que el listado.
  PAYMENT_REVIEW: { label: "Revisión de pago",     color: "bg-blue-600 text-white",    icon: "🔍" },
  APPROVED:       { label: "Abonada",              color: "bg-green-600 text-white",   icon: "✅" },
  REJECTED:       { label: "Rechazada",            color: "bg-red-600 text-white",     icon: "❌" },
  CANCELLED:      { label: "Cancelada",            color: "bg-slate-500 text-white",   icon: "🚫" },
};

const PAYMENT_LABEL = {
  EFECTIVO:      { label: "Efectivo",       icon: "💵" },
  TRANSFERENCIA: { label: "Transferencia",  icon: "🏦" },
  MERCADOPAGO:   { label: "MercadoPago",    icon: "💳" },
  COTIZACION:    { label: "Cotización",     icon: "📋" },
  A_CONVENIR:    { label: "A convenir",     icon: "🤝" },
};

const CHANNEL_LABEL = {
  WEB:       { label: "Web",       icon: "🌐" },
  MOSTRADOR: { label: "Mostrador", icon: "🏪" },
  WHATSAPP:  { label: "WhatsApp",  icon: "💬" },
  INSTAGRAM: { label: "Instagram", icon: "📸" },
  TELEFONO:  { label: "Teléfono",  icon: "📞" },
  MERCADOLIBRE: { label: "Mercado Libre", icon: "🤝" },
  MANUAL:    { label: "Manual",    icon: "✏️" },
  OTRO:      { label: "Otro",      icon: "📋" },
};

const TYPE_LABEL = {
  MINORISTA: { label: "Minorista", color: "bg-blue-600 text-white" },
  MAYORISTA: { label: "Mayorista", color: "bg-purple-600 text-white" },
};

const SHIPPING_LABEL = {
  RETIRO:           { label: "Retiro en local",   icon: "🏪" },
  ENVIO:            { label: "Acordar envío",     icon: "🚚" },
  CORREO_ARGENTINO: { label: "Envío por correo",  icon: "📮" },
  MOTO:             { label: "Envío en moto",     icon: "🛵" },
};

function formatDate(dateStr) {
  return new Date(dateStr).toLocaleString("es-AR", {
    day: "2-digit", month: "long", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });
}

// Atajo para montos que SIEMPRE son pesos. Los montos que dependen de la moneda de la línea usan
// formatPriceWithCurrency(monto, item.currency) explícitamente — mismo patrón que OrderHistory.jsx
// y Checkout.jsx. Antes esta función tenía ARS hardcodeado y se usaba para TODO, así que un ítem en
// dólares se mostraba con el "$" de pesos.
function formatPrice(price) {
  return formatPriceWithCurrency(price, "ARS");
}

// ── Separación de montos por moneda ────────────────────────────────────────────────────────────
// El sistema no convierte monedas en ningún punto: pesos y dólares se suman por separado y se
// muestran en renglones distintos. Cada línea de la orden guarda su moneda (OrderItem.currency,
// snapshot del momento de la venta), porque un mismo pedido puede mezclar ARS y USD.
const isUsdItem = (i) => (i.currency || "ARS") === "USD";
// % de descuento de la línea, o null si no tiene. price ya viene con el descuento aplicado y
// listPrice (el precio de lista) solo se guarda cuando hubo descuento. Ej: 69.999 → 67.899,03 = 3.
const lineDiscountPct = (i) => (i.listPrice != null && i.listPrice > i.price
  ? Math.round((1 - i.price / i.listPrice) * 1000) / 10
  : null);
const sumBy = (items, currency, pick) =>
  (items || [])
    .filter((i) => (isUsdItem(i) ? "USD" : "ARS") === currency)
    .reduce((s, i) => s + pick(i) * i.quantity, 0);

function InfoRow({ label, value }) {
  if (!value) return null;
  return (
    <div className="flex gap-2 text-sm">
      <span className="text-slate-500 font-medium min-w-[140px] flex-shrink-0">{label}</span>
      <span className="text-slate-800">{value}</span>
    </div>
  );
}

export default function AdminOrderDetail() {
  const { id } = useParams();
  const navigate = useNavigate();

  const [order, setOrder] = useState(null);
  const [loading, setLoading] = useState(true);
  const [shippingCostInput, setShippingCostInput] = useState(null); // null = sin tocar: muestra el del pedido
  const [updatingFields, setUpdatingFields] = useState(false);
  const [generatingShipping, setGeneratingShipping] = useState(false);
  const [trackingInput, setTrackingInput] = useState("");
  const [savingTracking, setSavingTracking] = useState(false);

  // Modo edición de pedido (Feature 90)
  const [editMode, setEditMode] = useState(false);
  const [editItems, setEditItems] = useState([]);
  // editDiscount: descuento sobre TODO el pedido, editable junto con los productos.
  // type "PERCENTAGE" (%) | "FIXED" (monto en pesos); value vacío = sin descuento.
  const [editDiscount, setEditDiscount] = useState({ type: "PERCENTAGE", value: "" });
  // "Agregar IVA (factura)" mientras se modifica el pedido (solo pedidos mayoristas, como el checkout)
  const [editInvoice, setEditInvoice] = useState(false);
  // editDate (14/12/2026, el dueño: "al editar venta también" la fecha): el día de la venta, "YYYY-MM-DD"
  const [editDate, setEditDate] = useState("");
  const [editTime, setEditTime] = useState(""); // la hora, "HH:MM" ("falta la hora", 14/12/2026)
  // "Aplicar promo" (descuento por monto) mientras se modifica el pedido. Arranca tildada si el pedido
  // ya la tiene. livePromos: las vigentes, para poder agregársela a un pedido que no la tenía.
  const [editPromo, setEditPromo] = useState(false);
  // Antes: const livePromos = useCartPromos(); — se leían una vez al entrar y, si fallaban, la casilla no
  // aparecía (como si no hubiera promo). Ahora se releen al entrar a "Modificar pedido" y un error se ve.
  const { promos: livePromos, error: promosError, reload: reloadPromos } = useCartPromosState();
  // Falló la lista de proveedores o la búsqueda de productos para agregar (no es "no hay", 01/12/2026)
  const [suppliersError, setSuppliersError] = useState(false);
  const [searchError, setSearchError] = useState(false);
  // Etiqueta de envío abierta: { initial, others, fromOrder } (ver openShippingLabel)
  const [labelModal, setLabelModal] = useState(null);
  const [loadingLabel, setLoadingLabel] = useState(false);
  const [uploadingItemImg, setUploadingItemImg] = useState({}); // { [idx]: bool }

  // Foto para un ítem libre sin imagen (modo edición): se sube a Cloudinary y queda en el ítem al guardar
  const uploadItemImage = async (idx, file) => {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast.error("La foto supera los 5 MB"); return; }
    setUploadingItemImg((p) => ({ ...p, [idx]: true }));
    try {
      const r = await ordersApi.uploadManualImage(file);
      setEditItems((prev) => prev.map((it, i) => i === idx ? { ...it, image: r.data.url, productImage: r.data.url } : it));
    } catch (err) {
      toast.error(err.response?.data?.error || "No se pudo subir la foto");
    } finally {
      setUploadingItemImg((p) => ({ ...p, [idx]: false }));
    }
  };
  const [savingEdit, setSavingEdit] = useState(false);
  // Modal que pregunta si el cambio de costo y/o de proveedor también se aplica al producto
  // (próximos pedidos). { open, cost: bool, supplier: bool } — qué cambió, para el texto.
  const [costModal, setCostModal] = useState(null);
  // Proveedores para el selector de cada línea al modificar el pedido (se cargan al entrar a editar).
  const [suppliers, setSuppliers] = useState([]);
  // "Ordenar por" de los productos, en pantalla y en la hoja impresa. Se recuerda en el navegador.
  const [itemSort, setItemSortState] = useState(loadOrderItemSort);
  const [productSearch, setProductSearch] = useState("");
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const searchTimer = useRef(null);
  // Variantes activas de los productos agregados en "Modificar pedido": productId → null (cargando) | [].
  const [variantCache, setVariantCache] = useState({});
  const [showOriginal, setShowOriginal] = useState(false);
  // Modal "¿con precios o sin precios?" antes de imprimir.
  const [printAsk, setPrintAsk] = useState(false);

  useEffect(() => {
    setLoading(true);
    ordersApi.getById(id)
      .then((res) => setOrder(res.data))
      .catch(() => toast.error("No se pudo cargar el pedido"))
      .finally(() => setLoading(false));
  }, [id]);

  const handleStatusChange = async (newStatus) => {
    try {
      await ordersApi.updateStatus(order.id, newStatus);
      setOrder((prev) => ({ ...prev, status: newStatus }));
      toast.success("Estado actualizado");
    } catch {
      toast.error("Error al actualizar el estado");
    }
  };

  const handleUpdateFields = async (fields) => {
    setUpdatingFields(true);
    try {
      // Antes: solo mergeaba los campos enviados. Cambiar el envío cambia el total, que lo calcula el servidor.
      const res = await ordersApi.updateFields(order.id, fields);
      setOrder((prev) => ({ ...prev, ...fields, ...res.data }));
      toast.success("Actualizado");
    } catch (err) {
      toast.error(err.response?.data?.error || "Error al actualizar");
    } finally {
      setUpdatingFields(false);
    }
  };

  // Un pedido por Mercado Pago ya tiene un link (o un pago) por el total anterior: cambiar el envío no lo actualiza.
  const mpShippingNote = () => {
    if (order.paymentMethod !== "MERCADOPAGO") return "";
    return order.status === "APPROVED"
      ? "\n\nEl pedido ya está cobrado por Mercado Pago: la diferencia no se cobra ni se devuelve sola, hay que hacerlo aparte."
      : "\n\nSi el cliente paga con el link de Mercado Pago que ya tiene, el monto no va a coincidir y el pedido queda en Revisión de pago.";
  };

  const handleShippingChange = (newMethod) => {
    if (newMethod === order.shippingMethod) return;
    const oldLabel = SHIPPING_LABEL[order.shippingMethod]?.label || order.shippingMethod;
    const newLabel = SHIPPING_LABEL[newMethod]?.label || newMethod;
    // Pasar a retiro saca el costo de envío del total (lo hace el servidor).
    const costNote = newMethod === "RETIRO" && order.shippingCost > 0
      ? `\n\nSe saca del total el costo de envío de ${formatPrice(order.shippingCost)}.${mpShippingNote()}`
      : "";
    if (!window.confirm(`¿Cambiar método de entrega?\n\n"${oldLabel}" → "${newLabel}"\n\nEsta acción modifica el pedido aunque ya esté entregado.${costNote}`)) return;
    handleUpdateFields({ shippingMethod: newMethod });
  };

  // Costo de envío cargado a mano (el del correo, una vez confirmado). Se suma al total.
  const handleSaveShippingCost = async () => {
    const cost = Number(shippingCostInput);
    if (shippingCostInput === "" || !Number.isFinite(cost) || cost < 0) return toast.error("Costo de envío inválido");
    if (order.paymentMethod === "MERCADOPAGO" && cost !== (order.shippingCost || 0)
      && !window.confirm(`¿Cambiar el costo de envío a ${formatPrice(cost)}?${mpShippingNote()}`)) return;
    await handleUpdateFields({ shippingCost: cost });
    setShippingCostInput(null);
  };

  const handleGenerateShipping = async () => {
    setGeneratingShipping(true);
    try {
      const res = await shippingApi.generate(order.id);
      toast.success("Envío generado en MiCorreo" + (res.data.trackingNumber ? ` · Tracking: ${res.data.trackingNumber}` : ""));
      setOrder((prev) => ({ ...prev, shippingImported: true, trackingNumber: res.data.trackingNumber || prev.trackingNumber }));
    } catch (err) {
      toast.error(err.response?.data?.error || "Error al generar el envío");
    } finally {
      setGeneratingShipping(false);
    }
  };

  const handleSaveTracking = async () => {
    if (!trackingInput.trim()) return;
    setSavingTracking(true);
    try {
      await shippingApi.setTrackingManual(order.id, trackingInput.trim());
      toast.success("Tracking actualizado");
      setOrder((prev) => ({ ...prev, shippingImported: true, trackingNumber: trackingInput.trim() }));
      setTrackingInput("");
    } catch {
      toast.error("Error al guardar el tracking");
    } finally {
      setSavingTracking(false);
    }
  };

  // Etiqueta de envío del cliente del pedido: la guardada más reciente (por cuenta, o si el pedido no
  // tiene cuenta, la de nombre idéntico sin cuenta). Si no hay, una nueva con los datos del pedido.
  const openShippingLabel = async () => {
    setLoadingLabel(true);
    try {
      const normName = (v) => (v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase().replace(/\s+/g, " ");
      const sameName = (a, b) => normName(a) === normName(b);
      let found = [];
      if (order.customerId) {
        found = (await shippingLabelsApi.list({ customerId: order.customerId })).data.labels || [];
      }
      if (found.length === 0 && order.customerName) {
        // También las pendientes de revisar (importadas de BarTender): al guardarla queda confirmada y
        // vinculada a este cliente. Primero las confirmadas.
        const byName = (await shippingLabelsApi.list({ search: order.customerName, includePending: true })).data.labels || [];
        found = byName
          .filter((l) => sameName(l.recipientName, order.customerName) && (!l.customerId || l.customerId === order.customerId))
          .sort((a, b) => Number(a.pending) - Number(b.pending));
      }
      const fromOrder = labelFromOrder(order, shippingAddressLines(deliveryAddressOf(order)));
      if (found.length > 0) {
        // Una etiqueta sin cuenta que es de este cliente: al guardarla queda vinculada
        const first = { ...found[0], customerId: found[0].customerId ?? order.customerId ?? null };
        setLabelModal({ initial: first, others: found, fromOrder });
      } else {
        setLabelModal({ initial: fromOrder, others: [], fromOrder: null });
      }
    } catch {
      toast.error("No se pudo abrir la etiqueta de envío");
    } finally {
      setLoadingLabel(false);
    }
  };

  const loadSuppliers = () => {
    setSuppliersError(false);
    suppliersApi.getAll().then((r) => setSuppliers(r.data || [])).catch(() => setSuppliersError(true));
  };

  const enterEditMode = () => {
    setEditItems((order.items || []).map((i) => ({
      itemId:       i.id,
      productId:    i.productId,
      name:         i.product?.name || "Producto",
      sku:          itemSku(i), // solo para mostrarlo: no se envía al guardar
      image:        i.product?.images?.[0] || null,
      // Ítem libre (sin producto en el catálogo): se le puede cargar una foto desde acá
      isFree:       !i.productId,
      productImage: i.productImage || null,
      quantity:     i.quantity,
      // price muestra el precio de LISTA (sin el descuento de la línea) y "desc" el % aplicado, para
      // poder editar las dos cosas por separado. Si la línea no tiene descuento, listPrice es null.
      price:        i.listPrice ?? i.price,
      desc:         i.listPrice && i.listPrice > i.price
        ? String(Math.round((1 - i.price / i.listPrice) * 1000) / 10)
        : "",
      // cost: costo efectivo actual (ítem → variante → producto) para mostrarlo como default editable
      cost:         i.cost ?? i.variant?.cost ?? i.product?.cost ?? "",
      // currency: solo para mostrar bien el "Total estimado" mientras se edita (no se envía al
      // backend — la moneda de la línea ya está guardada y no se cambia desde acá).
      currency:     i.currency || "ARS",
      variantId:    i.variantId || null,
      variantLabel: i.variantLabel || null,
      // supplierId: proveedor elegido para ESTE pedido ("" = el de siempre). productSupplier: el de
      // siempre (variante o producto), para mostrarlo en la opción por defecto del selector.
      supplierId:      i.supplierId ?? "",
      lineSupplier:    i.supplier ?? null,
      productSupplier: i.variant?.supplier ?? i.product?.supplier ?? null,
      // ivaRate: alícuota del producto, para mostrar el IVA en el "Total estimado" (los libres, 21%)
      ivaRate:         i.product?.ivaRate ?? null,
    })));
    // Mismo orden que se estaba viendo. Se ordena acá y al cambiar el criterio, no en cada render:
    // si no, una fila se movería de lugar mientras se escribe su precio o se elige su proveedor.
    setEditItems((rows) => sortOrderItems(rows, itemSort, editSortOpts));
    // Antes: .catch(() => {}) — sin aviso; el selector de proveedor quedaba solo con el de cada línea
    if (suppliers.length === 0) loadSuppliers();
    // Promos vigentes releídas al entrar a modificar (pueden haber empezado o terminado desde que se abrió)
    reloadPromos();
    setEditInvoice(!!order.wantsInvoice);
    setEditDate(localDay(new Date(order.createdAt)));
    setEditTime(localTime(new Date(order.createdAt)));
    setEditPromo(!!order.promoRule);
    setEditDiscount({
      type:  order.manualDiscountType || "PERCENTAGE",
      value: order.manualDiscountValue ? String(order.manualDiscountValue) : "",
    });
    setProductSearch("");
    setSearchResults([]);
    setVariantCache({}); // el stock de las variantes pudo cambiar desde la última vez
    setEditMode(true);
  };

  const cancelEditMode = () => {
    setEditMode(false);
    setEditItems([]);
    setProductSearch("");
    setSearchResults([]);
  };

  const updateEditQty = (idx, val) => {
    const qty = parseInt(val);
    if (isNaN(qty) || qty < 1) return;
    setEditItems((prev) => prev.map((it, i) => i === idx ? { ...it, quantity: qty } : it));
  };

  const updateEditPrice = (idx, val) => {
    setEditItems((prev) => prev.map((it, i) => i === idx ? { ...it, price: val } : it));
  };

  // Precio final de una línea = precio de lista menos su %
  const precioLineaConDesc = (it) => {
    const base = parseFloat(it.price) || 0;
    const d    = Math.min(100, Math.max(0, parseFloat(it.desc) || 0));
    return d > 0 ? Math.round(base * (1 - d / 100) * 100) / 100 : base;
  };

  const updateEditDesc = (idx, val) => {
    setEditItems((prev) => prev.map((it, i) => i === idx ? { ...it, desc: val } : it));
  };

  const updateEditCost = (idx, val) => {
    setEditItems((prev) => prev.map((it, i) => i === idx ? { ...it, cost: val } : it));
  };

  // Proveedor de la línea para este pedido ("" = el de siempre). Se usa en la orden de compra.
  const updateEditSupplier = (idx, val) => {
    setEditItems((prev) => prev.map((it, i) => i === idx ? { ...it, supplierId: val } : it));
  };

  // Nombre del proveedor de una fila del modo edición (el elegido, o el de siempre), para ordenar.
  // lineSupplier: el que ya tenía elegido la línea, por si la lista de proveedores no cargó todavía.
  const editRowSupplierName = (it) => {
    if (it.supplierId === "" || it.supplierId == null) return it.productSupplier?.name || "";
    return suppliers.find((s) => String(s.id) === String(it.supplierId))?.name
      || (String(it.lineSupplier?.id) === String(it.supplierId) ? it.lineSupplier.name : "");
  };
  const editSortOpts = { price: (it) => precioLineaConDesc(it), supplierName: editRowSupplierName };

  // Cambiar el "Ordenar por": se recuerda, y si se está editando, reordena las filas una vez.
  const setItemSort = (v) => {
    setItemSortState(v);
    saveOrderItemSort(v);
    if (editMode) setEditItems((rows) => sortOrderItems(rows, v, editSortOpts));
  };
  const renderSortSelect = () => (
    <label className="flex items-center gap-1.5 text-xs text-slate-500">
      Ordenar por
      <select
        value={itemSort}
        onChange={(e) => setItemSort(e.target.value)}
        className="border border-slate-300 rounded-lg px-2 py-1 text-xs bg-white text-slate-700"
      >
        {ORDER_ITEM_SORTS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
      </select>
    </label>
  );

  const removeEditItem = (idx) => {
    setEditItems((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleProductSearch = useCallback((q) => {
    setProductSearch(q);
    setSearchError(false);
    clearTimeout(searchTimer.current);
    if (!q.trim()) { setSearchResults([]); return; }
    searchTimer.current = setTimeout(async () => {
      setSearching(true);
      try {
        // Antes: active: "true", que el backend de /products/admin/all no usa (traía también los pausados)
        // Antes: limit: 8. El servidor ordena alfabético y corta: buscando "mini plug" solo llegaban
        // los primeros 8 (hasta "CABLE ALARGUE...") y el resto no aparecía nunca. La lista scrollea,
        // así que se traen todas las coincidencias (con un techo), igual que en la venta a mano.
        const res = await productsApi.getAllAdmin({ search: q, limit: 100, excludePaused: true });
        setSearchResults(res.data.products || []);
      } catch {
        // Antes: /* silent */ — quedaban los resultados de la búsqueda anterior, sin aviso (01/12/2026)
        setSearchResults([]);
        setSearchError(true);
      } finally {
        setSearching(false);
      }
    }, 300);
  }, []);

  // Variantes activas de un producto, para el selector de la línea (mismo pedido que la venta a mano).
  const loadVariants = (productId, productName) => {
    setVariantCache((prev) => ({ ...prev, [productId]: null }));
    productsApi.getById(productId)
      .then((res) => setVariantCache((prev) => ({ ...prev, [productId]: (res.data.variants || []).filter((v) => v.active) })))
      .catch(() => {
        // "error", no []: [] es "no tiene variantes" y escondía el selector, la pantalla dejaba guardar y
        // el servidor respondía "Elegí la variante de…" sin dónde elegirla (01/12/2026). Ver el botón
        // «Reintentar» de la línea.
        setVariantCache((prev) => ({ ...prev, [productId]: "error" }));
        toast.error(`No se pudieron cargar las variantes de "${productName}". Tocá «Reintentar» en la línea.`, { id: `variantes-${productId}` });
      });
  };

  // Elegir la variante de una línea agregada: su precio (según el tipo de cliente), su costo y su SKU.
  const selectEditVariant = (idx, variantIdValue) => {
    setEditItems((prev) => prev.map((it, i) => {
      if (i !== idx) return it;
      const product = it.catalogProduct;
      const cached = variantCache[it.productId];
      const variant = (Array.isArray(cached) ? cached : []).find((v) => String(v.id) === String(variantIdValue)) || null;
      const combo = Array.isArray(variant?.combination) ? variant.combination : [];
      const cost = variant?.cost ?? product?.cost;
      // Proveedor de siempre: el de la variante si tiene uno propio, si no el del producto. La variante
      // trae solo el id (supplierId), el nombre sale de la lista de proveedores.
      const variantSupplier = variant?.supplierId
        ? suppliers.find((s) => s.id === variant.supplierId) || null
        : null;
      return {
        ...it,
        variantId:    variant ? variant.id : null,
        variantLabel: variant ? combo.map((c) => `${c.name}: ${c.value}`).join(" / ") : null,
        sku:          variant?.sku || product?.sku || null,
        price:        priceParts(product, variant, order?.customerType === "MAYORISTA").price,
        cost:         cost ?? "",
        productSupplier: variantSupplier ?? product?.supplier ?? null,
      };
    }));
  };

  const addEditProduct = (product) => {
    // Con variantes el stock es de cada variante: hay que elegir una, y cada variante va en su línea.
    // Antes se agregaba sin variante y al guardar salía "Stock insuficiente… Disponible: 0" (el stock
    // del producto padre), aunque las variantes tuvieran cientos de unidades.
    const hasVariants = (product._count?.variants ?? 0) > 0;
    // Si ya está en la lista, solo incrementar cantidad
    const existingIdx = hasVariants ? -1 : editItems.findIndex((i) => i.productId === product.id && !i.variantId);
    if (existingIdx >= 0) {
      setEditItems((prev) => prev.map((it, i) => i === existingIdx ? { ...it, quantity: it.quantity + 1 } : it));
    } else {
      // Antes: product.wholesalePrice ?? product.salePrice ?? product.price — a un minorista le cargaba el precio
      // mayorista si el producto tenía uno. Ahora el de lista o el de campaña, según el cliente del pedido.
      const { price } = priceParts(product, null, order?.customerType === "MAYORISTA");
      setEditItems((prev) => [...prev, {
        productId:    product.id,
        name:         product.name,
        sku:          product.sku || null,
        image:        product.images?.[0] || null,
        quantity:     1,
        price:        price,
        cost:         product.cost ?? "",
        // La moneda la define el producto (la variante hereda la del padre)
        currency:     product.currency || "ARS",
        ivaRate:      product.ivaRate ?? null,
        variantId:    null,
        variantLabel: null,
        // Proveedor: igual que las filas que ya estaban (enterEditMode). Antes faltaba productSupplier y
        // un producto recién agregado decía "Sin proveedor" aunque tuviera uno (30/11/2026).
        supplierId:      "",
        lineSupplier:    null,
        productSupplier: product.supplier ?? null,
        // Solo en productos con variantes: muestra el selector y sirve para recalcular precio y costo.
        catalogProduct: hasVariants ? product : null,
      }]);
      // También si la carga anterior falló ("error"); antes solo si nunca se había pedido
      if (hasVariants && (variantCache[product.id] === undefined || variantCache[product.id] === "error")) loadVariants(product.id, product.name);
    }
    setProductSearch("");
    setSearchResults([]);
  };

  // Detecta si el admin cambió el costo de algún item EXISTENTE respecto del costo que tenía.
  // (Los items nuevos no disparan el modal: su costo se guarda solo en la orden.)
  const didCostChange = () => {
    return editItems.some((it) => {
      if (!it.itemId) return false;
      const orig = (order.items || []).find((oi) => oi.id === it.itemId);
      if (!orig) return false;
      const originalCost = orig.cost ?? orig.variant?.cost ?? orig.product?.cost ?? null;
      const newNum  = it.cost === "" || it.cost === null || it.cost === undefined ? null : parseFloat(it.cost);
      const origNum = originalCost === "" || originalCost === null || originalCost === undefined ? null : parseFloat(originalCost);
      return newNum !== origNum;
    });
  };

  // Ídem proveedor: algún item EXISTENTE con otro proveedor elegido que el que tenía la línea.
  const didSupplierChange = () => {
    return editItems.some((it) => {
      if (!it.itemId) return false;
      const orig = (order.items || []).find((oi) => oi.id === it.itemId);
      return orig && String(orig.supplierId ?? "") !== String(it.supplierId ?? "");
    });
  };

  const handleSaveEdit = () => {
    if (editItems.length === 0) {
      toast.error("El pedido debe tener al menos un producto");
      return;
    }
    // Producto con variantes agregado sin elegir cuál (mientras cargan también cuenta como sin elegir).
    // Antes: (variantCache[id]?.length ?? 1) > 0 — con un error guardado como [] la línea pasaba.
    const sinVariante = editItems.find((it) => {
      if (!it.catalogProduct || it.variantId) return false;
      const cached = variantCache[it.productId];
      return !Array.isArray(cached) || cached.length > 0; // cargando, falló o tiene variantes
    });
    if (sinVariante) {
      const cached = variantCache[sinVariante.productId];
      toast.error(cached === "error"
        ? `No se pudieron cargar las variantes de "${sinVariante.name}". Tocá «Reintentar» en la línea.`
        : !Array.isArray(cached)
          ? `Esperá que carguen las variantes de "${sinVariante.name}"`
          : `Elegí la variante de "${sinVariante.name}"`);
      return;
    }
    // Si cambió algún costo o proveedor, preguntar si se aplica también al producto (próximos pedidos).
    // Antes: solo el costo.
    const cost = didCostChange();
    const supplier = didSupplierChange();
    if (cost || supplier) {
      setCostModal({ open: true, cost, supplier });
    } else {
      doSaveEdit(false);
    }
  };

  // Ejecuta la modificación. applyCostToProduct = respuesta del modal (Sí/No); vale para el costo
  // y para el proveedor (es una sola pregunta).
  const doSaveEdit = async (applyCostToProduct) => {
    setCostModal(null);
    setSavingEdit(true);
    try {
      const payload = editItems.map((it) => {
        const lista = parseFloat(it.price) || 0;
        const final = precioLineaConDesc(it);
        return {
        ...(it.itemId ? { itemId: it.itemId } : {}),
        productId:    it.productId,
        quantity:     parseInt(it.quantity),
        // price es el precio ya con el descuento de la línea; listPrice el de lista (o null si no
        // tiene descuento, así el backend limpia el que hubiera).
        price:        final,
        listPrice:    final < lista ? lista : null,
        // cost: se envía siempre (vacío → el backend lo guarda como null y usa el costo del producto)
        cost:         it.cost === "" || it.cost === null || it.cost === undefined ? "" : it.cost,
        // supplierId: proveedor de la línea para este pedido (null = el de siempre). Los ítems libres
        // no tienen producto ni proveedor.
        ...(it.isFree ? {} : { supplierId: it.supplierId === "" || it.supplierId == null ? null : it.supplierId }),
        variantId:    it.variantId || undefined,
        variantLabel: it.variantLabel || undefined,
        // Foto cargada desde el modo edición (solo ítems libres)
        productImage: it.productImage || undefined,
        };
      });
      const res = await ordersApi.modifyOrder(order.id, payload, applyCostToProduct, {
        // Se mandan siempre (aunque estén vacíos) para poder sacar un descuento que ya existía.
        manualDiscountType:  editDiscount.value ? editDiscount.type : null,
        manualDiscountValue: editDiscount.value ? parseFloat(editDiscount.value) : null,
        // Fecha: solo si cambió (el servidor conserva la hora y no deja un día que todavía no llegó)
        // Antes: solo el día. Ahora también la hora; van los dos si cambió alguno.
        ...((editDate && editDate !== localDay(new Date(order.createdAt))) || (editTime && editTime !== localTime(new Date(order.createdAt)))
          ? { saleDate: editDate || localDay(new Date(order.createdAt)), saleTime: editTime || undefined } : {}),
        // Misma respuesta del modal para el proveedor: también al producto, o solo este pedido.
        applySupplierToProduct: applyCostToProduct,
        // IVA: solo se manda en un pedido mayorista (en uno minorista no se toca lo que tenga)
        ...(order.customerType === "MAYORISTA" ? { wantsInvoice: editInvoice } : {}),
        // Promo por monto: solo si se tildó o destildó (si no, el pedido sigue con la que tenía)
        ...(editPromo !== !!order.promoRule ? { applyPromo: editPromo } : {}),
      });
      setOrder(res.data);
      setEditMode(false);
      setEditItems([]);
      toast.success("Pedido modificado");
    } catch (err) {
      toast.error(err.response?.data?.error || "Error al modificar el pedido");
    } finally {
      setSavingEdit(false);
    }
  };

  // Antes el botón imprimía directo; ahora pregunta si la hoja lleva los precios (PrintPricesModal).
  // También en las cotizaciones: sin precios sirven para armar el pedido o entregarlo sin mostrar
  // montos. Antes: if (order.paymentMethod === "COTIZACION") return printOrder(true);
  const handlePrint = () => {
    if (!order) return;
    setPrintAsk(true);
  };

  // withPrices = false: sin precio por unidad, sin total por línea y sin totales; la cantidad pasa
  // a la columna de la derecha. Misma hoja que la impresión de la lista (AdminOrders.jsx).
  const printOrder = (withPrices) => {
    const printAddress = deliveryAddressOf(order);
    const status  = STATUS_CONFIG[order.status]          || STATUS_CONFIG.PENDING;
    const payment = PAYMENT_LABEL[order.paymentMethod]   || PAYMENT_LABEL.EFECTIVO;
    const type    = TYPE_LABEL[order.customerType]        || { label: order.customerType };
    const channel = CHANNEL_LABEL[order.salesChannel]    || { label: order.salesChannel, icon: "" };

    // Montos del papel, con la misma fuente que la pantalla (ver utils/orderTotals.js).
    const Tp = getOrderTotals(order);
    // Antes: const subtotalSinDesc = (order.items || []).reduce((s, i) => s + i.price * i.quantity, 0);
    // Comentado: sumaba pesos y dólares en el mismo número.
    const subtotalSinDesc = Tp.ars.subtotal;
    const hasDiscount = Tp.ars.discount > 0 || Tp.usd.discount > 0;
    const hasIva      = order.wantsInvoice && (Tp.ars.iva > 0 || Tp.usd.iva > 0);

    // En el orden elegido en "Ordenar por" (antes: (order.items || []) como se cargaron).
    const itemCards = sortOrderItems(order.items, itemSort).map((item) => {
      const imgSrc = item.product?.images?.[0] ? getImageUrl(item.product.images[0]) : null;
      // class="ph": el tamaño se elige en la hoja (Chico / Mediano / Grande, ver printPhotoSize.js).
      // Antes: width:40px;height:40px fijos.
      const imgHtml = imgSrc
        ? `<img src="${esc(imgSrc)}" alt="" class="ph" style="object-fit:cover;border-radius:6px;border:1px solid #e2e8f0;flex-shrink:0" />`
        : `<div class="ph" style="background:#f1f5f9;border-radius:6px;border:1px solid #e2e8f0;display:flex;align-items:center;justify-content:center;font-size:16px;flex-shrink:0">📦</div>`;
      // Ubicación en depósito (módulo/estante): se resalta para que quien separa el pedido sepa dónde buscar.
      // Si la variante tiene su propia ubicación, predomina; si no, cae a la del producto (fallback por campo).
      // class="loc": se muestra u oculta con la casilla "Módulo / estante" de la hoja (ver printLocation.js).
      const mod   = item.variant?.module ?? item.product?.module;
      const shelf = item.variant?.shelf  ?? item.product?.shelf;
      const locHtml = (mod || shelf)
        ? `<div class="loc" style="display:inline-flex;align-items:center;gap:5px;margin-top:3px;background:#fef3c7;border:1px solid #fcd34d;border-radius:6px;padding:2px 8px;font-size:11px;font-weight:700;color:#92400e">📍 ${mod ? `Módulo ${esc(mod)}` : ""}${mod && shelf ? " · " : ""}${shelf ? `Estante ${esc(shelf)}` : ""}</div>`
        : "";
      // Todo lo que sale del pedido va por esc(): antes el nombre, la nota y la variante se metían
      // crudos y un <img onerror> en la nota corría al imprimir.
      return `
      <tr>
        <td style="padding:7px 8px;border-bottom:1px solid #f1f5f9;vertical-align:middle">
          <div style="display:flex;align-items:center;gap:10px">
            ${imgHtml}
            <div>
              <div style="font-weight:600;font-size:12px;color:#1e293b">${esc(item.product?.name || "Producto")}</div>
              ${item.variantLabel ? item.variantLabel.split(" | ").map(v => `<div style="font-size:10px;color:#64748b;margin-top:1px">${esc(v)}</div>`).join("") : ""}
              ${locHtml}
              ${withPrices ? `<div style="font-size:11px;color:#94a3b8">${lineDiscountPct(item) != null
                ? `<span style="text-decoration:line-through;opacity:.6">${formatPriceWithCurrency(item.listPrice, item.currency)}</span> <span style="color:#16a34a;font-weight:700">${formatPriceWithCurrency(item.price, item.currency)}</span>`
                : formatPriceWithCurrency(item.price, item.currency)} c/u × ${item.quantity} unid.${lineDiscountPct(item) != null
                ? ` <span style="color:#16a34a;font-weight:700">(-${String(lineDiscountPct(item)).replace(".", ",")}%)</span>` : ""}</div>` : ""}
            </div>
          </div>
        </td>
        <td style="padding:7px 8px;border-bottom:1px solid #f1f5f9;text-align:right;font-size:13px;font-weight:700;color:#1e293b;white-space:nowrap;vertical-align:middle">${withPrices ? formatPriceWithCurrency(item.price * item.quantity, item.currency) : `${item.quantity} unid.`}</td>
      </tr>`;
    }).join("");

    // Totales de la impresión separados por moneda, igual que la impresión del cliente
    // (OrderDetail.jsx / OrderHistory.jsx). Este papel puede terminar en manos del cliente:
    // acá NO va el costo ni la ganancia, solo los totales de venta.
    // Antes se recalculaba acá desde los ítems (precio de lista), así que el papel salía SIN el
    // cupón ni el IVA aplicados. Ahora sale de Tp, calculado arriba con getOrderTotals().
    // const hasUsdPrint   = (order.items || []).some((i) => (i.currency || "ARS") === "USD");
    // const totalArsPrint = (order.items || []).filter(...).reduce(...);
    // const totalUsdPrint = (order.items || []).filter(...).reduce(...);
    const hasUsdPrint   = Tp.hasUsd;
    const totalArsPrint = Tp.ars.total;
    const totalUsdPrint = Tp.usd.total;
    const showArsPrint  = !hasUsdPrint || totalArsPrint > 0;
    const totLabelStyle = 'style="padding:8px 8px 0;font-size:15px;font-weight:900;color:#1e293b"';
    const totValueStyle = 'style="padding:8px 8px 0;text-align:right;font-size:15px;font-weight:900;color:#1e293b"';

    const totalRows = `
      <tr><td style="padding:4px 8px;font-size:12px;color:#64748b">Subtotal (${(order.items || []).reduce((s, i) => s + i.quantity, 0)} items)</td><td style="padding:4px 8px;text-align:right;font-size:12px;color:#64748b">${showArsPrint ? formatPrice(subtotalSinDesc) : ""}${hasUsdPrint && Tp.usd.subtotal > 0 ? `${showArsPrint ? "<br>" : ""}${formatPriceWithCurrency(Tp.usd.subtotal, "USD")}` : ""}</td></tr>
      ${Tp.ars.promo > 0 ? `<tr><td style="padding:4px 8px;font-size:12px;color:#16a34a">🎉 ${esc(promoLabel(order))}</td><td style="padding:4px 8px;text-align:right;font-size:12px;color:#16a34a">− ${formatPrice(Tp.ars.promo)}</td></tr>` : ""}
      <!-- Antes: \${hasDiscount ? ... − \${formatPrice(Tp.ars.discount)} ...}: el descuento por monto ahora va en su renglón de arriba y acá queda el resto -->
      ${(Tp.ars.discount - Tp.ars.promo > 0 || Tp.usd.discount > 0) ? `<tr><td style="padding:4px 8px;font-size:12px;color:#16a34a">🏷 Cupón${order.coupon?.code ? ` <strong>${esc(order.coupon.code)}</strong>` : ""}${order.coupon?.discountType === "PERCENTAGE" ? ` (${order.coupon.discountValue}% off)` : ""}</td><td style="padding:4px 8px;text-align:right;font-size:12px;color:#16a34a">− ${formatPrice(Tp.ars.discount - Tp.ars.promo)}${Tp.usd.discount > 0 ? `<br>− ${formatPriceWithCurrency(Tp.usd.discount, "USD")}` : ""}</td></tr>` : ""}
      ${hasIva ? `<tr><td style="padding:4px 8px;font-size:12px;color:#64748b">IVA</td><td style="padding:4px 8px;text-align:right;font-size:12px;color:#64748b">+ ${formatPrice(Tp.ars.iva)}${Tp.usd.iva > 0 ? `<br>+ ${formatPriceWithCurrency(Tp.usd.iva, "USD")}` : ""}</td></tr>` : ""}
      ${Tp.ars.shipping > 0 ? `<tr><td style="padding:4px 8px;font-size:12px;color:#64748b">Envío</td><td style="padding:4px 8px;text-align:right;font-size:12px;color:#64748b">+ ${formatPrice(Tp.ars.shipping)}</td></tr>` : ""}
      ${showArsPrint ? `<tr style="border-top:2px solid #1e293b"><td ${totLabelStyle}>TOTAL${hasUsdPrint ? " ARS" : ""}</td><td ${totValueStyle}>${formatPrice(totalArsPrint)}</td></tr>` : ""}
      ${hasUsdPrint ? `<tr ${showArsPrint ? "" : 'style="border-top:2px solid #1e293b"'}><td ${totLabelStyle}>TOTAL USD</td><td ${totValueStyle}>${formatPriceWithCurrency(totalUsdPrint, "USD")}</td></tr>` : ""}`;

    // Sin precios, el cierre de la hoja es solo el total de unidades.
    const unitsRow = `<tr style="border-top:2px solid #1e293b"><td ${totLabelStyle}>UNIDADES</td><td ${totValueStyle}>${(order.items || []).reduce((s, i) => s + i.quantity, 0)}</td></tr>`;

    const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Orden #${order.id} — IGWT Store</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size: 12px; color: #1e293b; background: #f1f5f9; }
    .page { max-width: 720px; margin: 0 auto; background: #fff; padding: 28px; }
    .header { display: flex; justify-content: space-between; align-items: center; padding-bottom: 14px; border-bottom: 2px solid #1e40af; margin-bottom: 16px; }
    .logo-name { font-size: 18px; font-weight: 900; color: #1e40af; }
    .order-badge { background: #1e40af; color: #fff; border-radius: 8px; padding: 5px 14px; font-size: 16px; font-weight: 900; }
    .order-date { font-size: 10px; color: #94a3b8; text-align: right; margin-top: 4px; }
    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 14px; }
    .card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; }
    .card-title { font-size: 9px; text-transform: uppercase; letter-spacing: .08em; color: #94a3b8; font-weight: 800; margin-bottom: 8px; }
    .row { display: flex; gap: 6px; align-items: baseline; margin-bottom: 4px; }
    .row-label { font-size: 10px; color: #94a3b8; min-width: 72px; flex-shrink: 0; }
    .row-value { font-size: 12px; font-weight: 600; color: #1e293b; }
    .section-title { font-size: 9px; text-transform: uppercase; letter-spacing: .08em; color: #94a3b8; font-weight: 800; margin-bottom: 6px; }
    table { width: 100%; border-collapse: collapse; }
    .totals-table { margin-left: auto; width: 260px; margin-top: 10px; border-top: 1px solid #e2e8f0; }
    .note-box { border-radius: 6px; padding: 7px 10px; margin-bottom: 10px; font-size: 11px; }
    .footer { margin-top: 20px; padding-top: 10px; border-top: 1px solid #e2e8f0; color: #cbd5e1; font-size: 9px; text-align: center; }
    @media print { body { background: #fff; } .page { padding: 16px; max-width: 100%; } .print-btn { display: none !important; } }
    ${photoSizeCss(40)}
    ${locationCss()}
  </style>
</head>
<body>
<div class="print-btn" style="position:fixed;top:12px;right:12px;z-index:9999;display:flex;align-items:center;gap:8px">
  ${order.paymentMethod === "COTIZACION"
    ? locationControlsHtml(LOCATION_KEYS.cotizaciones, false)
    : locationControlsHtml(LOCATION_KEYS.orders, true)}
  ${photoSizeControlsHtml(PHOTO_SIZE_KEYS.orders, 40)}
  <button onclick="window.print()" style="background:#1e40af;color:#fff;border:none;border-radius:8px;padding:10px 20px;font-size:14px;font-weight:700;cursor:pointer">🖨️ Imprimir</button>
</div>
<div class="page">
  <div class="header">
    <div><div class="logo-name">⚡ IGWT Store</div></div>
    <div>
      <div class="order-badge">Orden #${order.id}</div>
      <div class="order-date">${formatDate(order.createdAt)}</div>
    </div>
  </div>

  <div class="two-col">
    <div class="card">
      <div class="card-title">Cliente</div>
      <div class="row"><span class="row-label">Nombre</span><span class="row-value">${esc(order.customerName)}</span></div>
      <div class="row"><span class="row-label">Tipo</span><span class="row-value">${esc(type.label)}</span></div>
      ${order.customerEmail ? `<div class="row"><span class="row-label">Email</span><span class="row-value" style="font-weight:400;font-size:11px">${esc(order.customerEmail)}</span></div>` : ""}
      ${order.customerPhone ? `<div class="row"><span class="row-label">Teléfono</span><span class="row-value">${esc(order.customerPhone)}</span></div>` : ""}
    </div>
    <div class="card">
      <div class="card-title">Pedido</div>
      <div class="row"><span class="row-label">Estado</span><span class="row-value">${esc(status.label)}</span></div>
      <div class="row"><span class="row-label">Pago</span><span class="row-value">${payment.icon} ${esc(payment.label)}</span></div>
      <div class="row"><span class="row-label">Canal</span><span class="row-value">${channel.icon} ${esc(channel.label)}</span></div>
      ${order.wantsInvoice ? `<div class="row"><span class="row-label">Factura</span><span class="row-value" style="color:#2563eb">Solicitada — IVA incluido</span></div>` : ""}
    </div>
  </div>

  ${printAddress ? `<div class="card" style="margin-bottom:14px">
    <div class="card-title">Entrega: ${esc((SHIPPING_LABEL[order.shippingMethod] || {}).label || order.shippingMethod)}${printAddress.zoneName ? ` · ${esc(printAddress.zoneName)}` : ""}</div>
    ${shippingAddressLines(printAddress).map((line) => `<div style="font-size:12px;font-weight:600">${esc(line)}</div>`).join("")}
    ${printAddress.deliveryDate ? `<div style="font-size:12px;margin-top:4px">Entrega estimada: <strong>${esc(formatDeliveryDate(printAddress.deliveryDate))}</strong></div>` : ""}
  </div>` : ""}
  ${order.customerNote ? `<div class="note-box" style="background:#fffbeb;border:1px solid #fde68a;color:#92400e">💬 <strong>Nota del cliente:</strong> ${esc(order.customerNote)}</div>` : ""}
  ${order.adminNotes   ? `<div class="note-box" style="background:#eff6ff;border:1px solid #bfdbfe;color:#1e40af">📋 <strong>Nota interna:</strong> ${esc(order.adminNotes)}</div>` : ""}

  <div class="section-title">Productos</div>
  <table><tbody>${itemCards}</tbody></table>

  <table class="totals-table"><tbody>${withPrices ? totalRows : unitsRow}</tbody></table>

  <div class="footer">Generado el ${new Date().toLocaleString("es-AR")} · IGWT Store</div>
</div>
</body>
</html>`;

    const blob = new Blob([html], { type: "text/html" });
    const url  = URL.createObjectURL(blob);
    const win  = window.open(url, "_blank", "width=820,height=760");
    win.onload = () => { win.focus(); URL.revokeObjectURL(url); };
  };

  if (loading) {
    return (
      <AdminLayout>
        <div className="flex items-center justify-center py-32">
          <div className="w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin" />
        </div>
      </AdminLayout>
    );
  }

  if (!order) {
    return (
      <AdminLayout>
        <div className="text-center py-32 text-slate-400">
          <p className="text-lg">Pedido no encontrado</p>
          <button onClick={() => navigate("/admin/ordenes")} className="mt-4 text-blue-600 hover:underline text-sm">
            ← Volver a pedidos
          </button>
        </div>
      </AdminLayout>
    );
  }

  // Montos separados por moneda (ver utils/orderTotals.js). Se calcula acá arriba porque el resto
  // de la pantalla —incluido el bloque del pedido original— se apoya en estos números.
  const T = getOrderTotals(order);

  // discount / iva / subtotal son la parte EN PESOS. Antes salían directo de los campos de la orden,
  // que en un pedido mixto mezclaban las dos monedas.
  // Antes: const discount = order.couponDiscount || 0;
  //        const iva = order.ivaAmount || 0;
  //        const subtotal = order.total + discount - iva;
  const discount = T.ars.discount;
  const iva = T.ars.iva;
  const subtotal = T.ars.subtotal;
  const isMayorista = order.customerType === "MAYORISTA";

  // Snapshot: puede ser array (formato viejo) u objeto { items, total, ivaAmount, couponDiscount } (formato nuevo)
  const rawSnap          = order.originalSnapshot;
  const isSnapObj        = rawSnap && !Array.isArray(rawSnap);
  const originalItems    = isSnapObj ? (rawSnap.items || []) : (rawSnap || []);
  const subtotalOriginal = originalItems.reduce((s, i) => s + i.price * i.quantity, 0);
  const originalDiscount = isSnapObj ? (rawSnap.couponDiscount || 0) : discount;
  const ivaRate          = subtotal > 0 && iva > 0 ? iva / subtotal : 0;
  const originalIva      = isSnapObj ? (rawSnap.ivaAmount || 0) : Math.round(subtotalOriginal * ivaRate * 100) / 100;
  const originalTotal    = isSnapObj ? rawSnap.total : (subtotalOriginal + originalIva - originalDiscount);
  const originalShipping = isSnapObj ? (rawSnap.shippingCost || 0) : 0;
  const deliveryAddress  = deliveryAddressOf(order);

  // ── Totales por moneda ─────────────────────────────────────────────────────────────────────
  // Un pedido puede mezclar ítems en pesos y en dólares (por eso el backend fuerza A_CONVENIR
  // cuando un minorista carga algo en USD). Como no hay conversión, los dos se suman por separado
  // y se muestran en renglones distintos — mismo criterio que ya usan el carrito, el checkout, el
  // detalle del cliente (OrderDetail.jsx) y la Caja.
  // COMENTADO: recalculaba los totales desde los ítems, lo que dejaba afuera el cupón y el IVA en
  // los pedidos mixtos (mostraba el precio de lista como Total). Ahora el backend guarda cada moneda
  // en su propio campo y getOrderTotals() los lee, con fallback automático para los pedidos viejos.
  // const hasUsd   = (order.items || []).some(isUsdItem);
  // const totalArs = sumBy(order.items, "ARS", (i) => i.price);
  // const totalUsd = sumBy(order.items, "USD", (i) => i.price);
  // const saleArs  = hasUsd ? totalArs : order.total;
  const hasUsd   = T.hasUsd;
  const saleArs  = T.ars.total;
  const totalUsd = T.usd.total;
  // Con dólares en el pedido, el renglón de pesos se muestra solo si realmente hay parte en pesos.
  const showArs  = !hasUsd || T.ars.total > 0 || T.ars.subtotal > 0;

  // ── Costo y ganancia de la venta (SOLO ADMIN) ──────────────────────────────────────────────
  // Estos números NO se muestran nunca al cliente: se calculan acá, en la página del panel, a
  // partir de datos que solo devuelve GET /api/orders/:id (ruta adminMiddleware). No se tocan
  // OrderDetail.jsx / OrderHistory.jsx (vistas del cliente) ni la impresión del pedido, que puede
  // terminar en manos del cliente junto con el paquete.
  //
  // Costo unitario: mismo criterio que el backend en getStats/getStatsUsd. El snapshot del ítem
  // (OrderItem.cost) manda siempre y ya está en la moneda de la línea. Los costos MAESTROS de la
  // variante y del producto viven en Product.currency, que no tiene por qué coincidir con la moneda
  // de la línea vendida — cuando no coincide se devuelve 0 en vez de sumar dólares dentro del total
  // en pesos (es lo mismo que hace costoMaestroEnMoneda() en el backend). Se usa ?? y != null (no ||)
  // para respetar un costo cargado en 0.
  const itemUnitCost = (i) => {
    if (i.cost != null) return i.cost;
    const lineCurrency = isUsdItem(i) ? "USD" : "ARS";
    // La variante NO tiene moneda propia: hereda la del producto (ver ProductVariant.currency,
    // deprecado en schema.prisma), así que el mismo control cubre los dos fallbacks.
    if ((i.product?.currency || "ARS") !== lineCurrency) return 0;
    return i.variant?.cost ?? i.product?.cost ?? 0;
  };
  const costArs = sumBy(order.items, "ARS", itemUnitCost);
  const costUsd = sumBy(order.items, "USD", itemUnitCost);
  // COMENTADO: la ganancia salía del Total, que incluye el IVA. El IVA se le cobra al cliente para
  // girárselo a ARCA — entra y sale, nunca fue plata de la tienda —, así que contarlo como ganancia
  // la inflaba. En un pedido de $100.000 + 21% mostraba $21.000 de ganancia que no existen.
  // const profitArs   = saleArs - costArs;
  // const profitUsd   = totalUsd - costUsd;
  // Ahora: (total SIN IVA, ya neto de cupón) − costo. Ver profitFromTotals().
  const profitArs   = profitFromTotals(T.ars, costArs);
  const profitUsd   = profitFromTotals(T.usd, costUsd);

  // ── Ítems sin costo ────────────────────────────────────────────────────────────────────────
  // Un ítem sin costo suma 0 al costo, y eso INFLA la ganancia: si de 5 productos hay 2 sin costo
  // cargado, la ganancia que se muestra es mayor que la real y no hay forma de darse cuenta.
  //
  // "Tiene costo" = costo > 0, mismo criterio que capitalStatus en product.controller.js (la tarjeta
  // "Capital total en stock" ya marca noCost cuando cost es null O 0). Un 0 no se interpreta como
  // "es gratis": crear un producto con costo 0 está prohibido por el backend, así que un 0 guardado
  // siempre significa que nunca se cargó.
  const itemHasCost = (i) => {
    if (i.cost != null) return i.cost > 0;
    const lineCurrency = isUsdItem(i) ? "USD" : "ARS";
    // Costo maestro en otra moneda: no se puede usar (no se convierte), cuenta como faltante.
    if ((i.product?.currency || "ARS") !== lineCurrency) return false;
    return (i.variant?.cost ?? i.product?.cost ?? 0) > 0;
  };
  const itemsSinCosto = (order.items || []).filter((i) => !itemHasCost(i));
  // Si NINGÚN ítem tiene costo, no hay nada real que mostrar: se oculta el bloque entero en vez de
  // mentir con "Costo $0 / Ganancia = Total". Si solo faltan ALGUNOS, se muestra con la advertencia.
  const hasCostData = itemsSinCosto.length < (order.items || []).length;
  const costoParcial = hasCostData && itemsSinCosto.length > 0;
  // Líneas con el costo MAYOR que el precio al que se venden (26/11/2026): casi siempre un costo mal
  // cargado (pasó con un cargador: 45.000 en vez de 4.500) que se come la ganancia del pedido entero.
  const itemsBajoCosto = (order.items || [])
    .map((i) => ({ item: i, hit: costoSobrePrecio(itemUnitCost(i), i.price) }))
    .filter((x) => x.hit);
  // hayIva: para aclarar en pantalla por qué la ganancia no es simplemente Total − Costo.
  const hayIva = (T.ars.iva || 0) > 0 || (T.usd.iva || 0) > 0;

  // Renderiza un monto en pesos y, debajo, el de dólares si el pedido mezcla monedas. Nunca los suma.
  // Es una función (no un componente) para no remontar nodos en cada render.
  const moneyPair = (ars, usd, { prefix = "", arsClass = "", usdClass = "" } = {}) => (
    <div className="text-right leading-tight">
      {showArs && <div className={arsClass}>{prefix}{formatPrice(ars)}</div>}
      {hasUsd  && <div className={usdClass}>{prefix}{formatPriceWithCurrency(usd, "USD")}</div>}
    </div>
  );

  const statusInfo = STATUS_CONFIG[order.status] || STATUS_CONFIG.PENDING;
  const paymentInfo = PAYMENT_LABEL[order.paymentMethod] || PAYMENT_LABEL.EFECTIVO;
  const shippingInfo = SHIPPING_LABEL[order.shippingMethod] || SHIPPING_LABEL.RETIRO;
  const channelInfo = CHANNEL_LABEL[order.salesChannel] || CHANNEL_LABEL.WEB;
  const typeInfo = TYPE_LABEL[order.customerType] || TYPE_LABEL.MINORISTA;

  const fulfillmentStages = [
    { value: "PENDIENTE",      label: "Pendiente",      icon: "🕐", color: "bg-slate-100 text-slate-700" },
    { value: "EN_PREPARACION", label: "En preparación", icon: "🔧", color: "bg-yellow-100 text-yellow-800" },
    order.shippingMethod === "RETIRO"
      ? { value: "ENVIADO", label: "Pedido listo", icon: "🏪", color: "bg-orange-100 text-orange-800" }
      : order.shippingMethod === "CORREO_ARGENTINO"
      ? { value: "ENVIADO", label: "En camino",    icon: "📮", color: "bg-red-100 text-red-800" }
      : order.shippingMethod === "MOTO"
      ? { value: "ENVIADO", label: "En camino",    icon: "🛵", color: "bg-red-100 text-red-800" }
      : { value: "ENVIADO", label: "Enviado",      icon: "🚚", color: "bg-blue-100 text-blue-800" },
    { value: "ENTREGADO", label: "Entregado", icon: "✅", color: "bg-green-100 text-green-800" },
  ];
  const fulfillmentCurrent = order.fulfillmentStatus || "PENDIENTE";
  const fulfillmentCurrentIdx = fulfillmentStages.findIndex((s) => s.value === fulfillmentCurrent);

  return (
    <AdminLayout>
      <div className="max-w-5xl mx-auto px-4 py-6 space-y-6">

        {/* Header */}
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-3">
            <button
              onClick={() => navigate("/admin/ordenes")}
              className="p-2 rounded-lg hover:bg-slate-100 text-slate-500 transition-colors"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            <div>
              <h1 className="text-2xl font-bold text-slate-800">Pedido #{order.id}</h1>
              <p className="text-sm text-slate-500">{formatDate(order.createdAt)}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {order.isModified && (
              <span className="px-2.5 py-1 bg-orange-100 text-orange-700 text-xs font-bold rounded-full border border-orange-200">
                ✏️ Pedido modificado
              </span>
            )}
            <button
              onClick={handlePrint}
              className="flex items-center gap-2 px-4 py-2 text-sm font-semibold text-slate-700 border border-slate-300 rounded-xl hover:bg-slate-50 transition-colors"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
              </svg>
              Imprimir
            </button>
            {/* Orden de compra a proveedores — vista de selección de productos a comprar */}
            <button
              onClick={() => navigate(`/admin/ordenes/${order.id}/compra`)}
              className="flex items-center gap-2 px-4 py-2 text-sm font-semibold text-amber-800 bg-amber-100 hover:bg-amber-200 rounded-xl transition-colors"
              title="Generar orden de compra a proveedores"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z" />
              </svg>
              Orden de compra
            </button>
            {/* Etiqueta de envío de 10×15 del cliente (la que antes se hacía en BarTender) */}
            <button
              onClick={openShippingLabel}
              disabled={loadingLabel}
              className="flex items-center gap-2 px-4 py-2 text-sm font-semibold text-blue-800 bg-blue-100 hover:bg-blue-200 rounded-xl transition-colors disabled:opacity-50"
              title="Abrir, editar e imprimir la etiqueta de envío del cliente"
            >
              🏷 {loadingLabel ? "Abriendo…" : "Etiqueta de envío"}
            </button>
            {!editMode && (
              <button
                onClick={enterEditMode}
                className="flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-orange-500 hover:bg-orange-600 rounded-xl transition-colors"
              >
                ✏️ Modificar pedido
              </button>
            )}
            <span className={`px-3 py-1.5 rounded-xl text-sm font-bold ${statusInfo.color}`}>
              {statusInfo.icon} {statusInfo.label}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">

          {/* Columna izquierda: info + items */}
          <div className="lg:col-span-2 space-y-6">

            {/* Datos del cliente */}
            <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4">
              <h2 className="font-bold text-slate-800 text-base">Datos del cliente</h2>
              <div className="space-y-2">
                <InfoRow label="Nombre" value={order.customerName} />
                <InfoRow label="Email" value={order.customerEmail} />
                <InfoRow label="Teléfono" value={order.customerPhone} />
                <InfoRow label="ID pago MP" value={order.mpPaymentId} />
              </div>
              <div className="flex flex-wrap gap-2 pt-2 border-t border-slate-100">
                <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${typeInfo.color}`}>
                  {typeInfo.label}
                </span>
                <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-slate-100 text-slate-700">
                  {channelInfo.icon} {channelInfo.label}
                </span>
                <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-slate-100 text-slate-700">
                  {paymentInfo.icon} {paymentInfo.label}
                </span>
                <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-orange-100 text-orange-700">
                  {shippingInfo.icon} {shippingInfo.label}
                </span>
              </div>
            </div>

            {/* Notas */}
            {(order.customerNote || order.adminNotes) && (
              <div className="space-y-3">
                {order.customerNote && (
                  <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4">
                    <p className="text-xs font-bold text-amber-700 mb-1">💬 Nota del cliente</p>
                    <p className="text-sm text-amber-900">{order.customerNote}</p>
                  </div>
                )}
                {order.adminNotes && (
                  <div className="bg-blue-50 border border-blue-200 rounded-2xl p-4">
                    <p className="text-xs font-bold text-blue-700 mb-1">🔒 Notas internas</p>
                    <p className="text-sm text-blue-900">{order.adminNotes}</p>
                  </div>
                )}
              </div>
            )}

            {/* Productos — modo edición o modo lectura */}
            {editMode ? (
              <div className="bg-white rounded-2xl border border-orange-300 p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="font-bold text-slate-800 text-base">✏️ Modificando pedido</h2>
                  <div className="flex items-center gap-3 flex-wrap justify-end">
                    {renderSortSelect()}
                    {/* Antes era un "Cancelar" subrayado chiquito que se perdía en la esquina */}
                    <button
                      onClick={cancelEditMode}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-xl border-2 border-slate-300 bg-white text-sm font-bold text-slate-600 hover:bg-slate-100 hover:border-slate-400 hover:text-slate-800 transition-colors"
                    >
                      ✕ Cancelar
                    </button>
                  </div>
                </div>

                {/* 01/12/2026: lista de proveedores que no se pudo leer (antes: sin aviso) */}
                {suppliersError && (
                  <LoadErrorRetry compact message="No se pudo cargar la lista de proveedores (cada línea muestra el que ya tenía)" onRetry={loadSuppliers} />
                )}

                {/* Items editables */}
                <div className="space-y-2">
                  {editItems.map((item, idx) => (
                    // En el celular la fila se parte: arriba foto, nombre y ✕; abajo los campos, cada uno en
                    // su renglón a todo el ancho. Antes iban en una columna angosta al costado del nombre y
                    // no se leía lo que se escribía. Desde sm (640px) es la fila de siempre.
                    <div key={idx} className="flex flex-wrap sm:flex-nowrap items-center gap-3 p-3 bg-slate-50 rounded-xl">
                      <div className="w-10 h-10 rounded-lg overflow-hidden bg-white border border-slate-200 flex-shrink-0">
                        {item.image ? (
                          <img src={getImageUrl(item.image)} alt="" className="w-full h-full object-contain p-0.5" />
                        ) : item.isFree ? (
                          /* Ítem libre sin foto: la cajita es un botón para subir una */
                          <label
                            title="Agregar foto a este producto"
                            className={`w-full h-full flex items-center justify-center cursor-pointer text-amber-600 hover:bg-amber-50 border-2 border-dashed border-amber-300 rounded-lg ${uploadingItemImg[idx] ? "opacity-50 pointer-events-none" : ""}`}
                          >
                            <span className="material-symbols-outlined" style={{ fontSize: 20 }}>{uploadingItemImg[idx] ? "hourglass_top" : "add_a_photo"}</span>
                            <input type="file" accept="image/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; uploadItemImage(idx, f); }} />
                          </label>
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-slate-300">📦</div>
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold text-slate-800 truncate">{item.name}</p>
                        {item.catalogProduct ? (() => {
                          // Línea recién agregada de un producto con variantes: elegir cuál
                          const variants = variantCache[item.productId];
                          // Falló la carga (no es "sin variantes"): avisar y dejar reintentar
                          if (variants === "error") return (
                            <p className="text-xs text-red-600 mt-1">
                              No se pudieron cargar las variantes.{" "}
                              <button type="button" onClick={() => loadVariants(item.productId, item.name)} className="font-semibold underline">Reintentar</button>
                            </p>
                          );
                          if (!Array.isArray(variants)) return <p className="text-xs text-slate-400 mt-1">Cargando variantes...</p>;
                          if (variants.length === 0) return null;
                          return (
                            <select
                              value={item.variantId ?? ""}
                              onChange={(e) => selectEditVariant(idx, e.target.value)}
                              title="El stock se descuenta de la variante elegida"
                              className={`mt-1 w-full max-w-xs border rounded-lg px-1.5 py-1 text-xs bg-white ${
                                item.variantId ? "border-slate-300 text-slate-700" : "border-amber-400 text-amber-800 font-semibold"
                              }`}
                            >
                              <option value="">— Elegí la variante —</option>
                              {variants.map((v) => {
                                const combo = Array.isArray(v.combination) ? v.combination : [];
                                const label = combo.map((c) => `${c.name}: ${c.value}`).join(" / ") || v.sku || `#${v.id}`;
                                const sinStock = !v.stockUnlimited && v.stock <= 0;
                                return (
                                  <option key={v.id} value={v.id} disabled={sinStock}>
                                    {label} (stock: {v.stockUnlimited ? "∞" : v.stock}){sinStock ? " — sin stock" : ""}
                                  </option>
                                );
                              })}
                            </select>
                          );
                        })() : item.variantLabel && <p className="text-xs text-blue-500">{item.variantLabel}</p>}
                        {item.sku && <p className="text-[11px] text-slate-500 mt-0.5">SKU: {item.sku}</p>}
                      </div>
                      {/* Precio de venta + costo (proveedor) + cantidad editables */}
                      <div className="order-last w-full sm:order-none sm:w-auto flex flex-col items-stretch sm:items-end gap-1.5 sm:gap-1">
                        <div className="flex items-center gap-1">
                          <span className="text-xs sm:text-[10px] text-slate-500 sm:text-slate-400 w-16 sm:w-12 sm:text-right">Venta $</span>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={item.price}
                            onChange={(e) => updateEditPrice(idx, e.target.value)}
                            className="flex-1 sm:flex-none sm:w-24 text-right border border-slate-300 rounded-lg px-2 py-2 sm:py-1 text-base sm:text-sm"
                          />
                        </div>
                        {/* En rojo si el costo supera el precio de venta de la línea (26/11/2026, ver utils/costCheck.js) */}
                        {(() => {
                          const hit = costoSobrePrecio(item.cost, precioLineaConDesc(item));
                          return (
                            <>
                              <div className="flex items-center gap-1">
                                <span className="text-xs sm:text-[10px] text-slate-500 sm:text-slate-400 w-16 sm:w-12 sm:text-right">Costo $</span>
                                <input
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  value={item.cost}
                                  onChange={(e) => updateEditCost(idx, e.target.value)}
                                  placeholder="—"
                                  title="Costo del proveedor para este pedido (se usa en la orden de compra)"
                                  className={`flex-1 sm:flex-none sm:w-24 text-right border rounded-lg px-2 py-2 sm:py-1 text-base sm:text-sm ${hit ? "border-red-400 bg-red-50 text-red-700 font-semibold" : "border-slate-300"}`}
                                />
                              </div>
                              {hit && (
                                <p className="text-[11px] font-semibold leading-tight text-red-600 sm:text-right sm:max-w-[10rem]">
                                  ⚠ Mayor que la venta{hit.ceroDeMas ? " ¿un cero de más?" : ""}
                                </p>
                              )}
                            </>
                          );
                        })()}
                        {/* Proveedor de este producto para ESTE pedido (como el costo). La primera
                            opción es el de siempre (variante o producto). Los ítems libres no tienen. */}
                        {!item.isFree && (
                          <div className="flex items-center gap-1">
                            <span className="text-xs sm:text-[10px] text-slate-500 sm:text-slate-400 w-16 sm:w-12 sm:text-right">🏭 Prov.</span>
                            <select
                              value={item.supplierId ?? ""}
                              onChange={(e) => updateEditSupplier(idx, e.target.value)}
                              title="Proveedor de este producto para este pedido (se usa en la orden de compra)"
                              className={`flex-1 sm:flex-none sm:w-40 border rounded-lg px-1.5 py-2 sm:py-1 text-sm sm:text-xs bg-white ${
                                item.supplierId !== "" && item.supplierId != null ? "border-blue-400 text-blue-800 font-semibold" : "border-slate-300 text-slate-700"
                              }`}
                            >
                              <option value="">{item.productSupplier ? `${item.productSupplier.name} (el de siempre)` : "Sin proveedor"}</option>
                              {(suppliers.length ? suppliers : item.lineSupplier ? [item.lineSupplier] : [])
                                .filter((s) => s.id !== item.productSupplier?.id)
                                .map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                            </select>
                          </div>
                        )}
                        {/* Descuento de este producto: baja su precio de venta. El de lista queda
                            guardado para mostrarlo tachado en la cotización y en la impresión.
                            Va resaltado (etiqueta verde + borde propio) porque entre "Venta", "Costo"
                            y "Cantidad" pasaba por un campo más y no se notaba que era el descuento. */}
                        <div className="flex items-center gap-1">
                          <span className={`text-xs sm:text-[10px] font-bold w-16 sm:w-12 sm:text-right ${parseFloat(item.desc) > 0 ? "text-emerald-700" : "text-emerald-600"}`}>
                            🏷 Desc.
                          </span>
                          <div className="relative flex-1 sm:flex-none sm:w-24">
                            <input
                              type="number"
                              min="0"
                              max="100"
                              step="1"
                              value={item.desc || ""}
                              onChange={(e) => updateEditDesc(idx, e.target.value)}
                              placeholder="0"
                              title="Descuento de este producto, en porcentaje"
                              className={`w-full text-right rounded-lg pl-2 pr-6 py-2 sm:py-1 text-base sm:text-sm border-2 transition-colors ${
                                parseFloat(item.desc) > 0
                                  ? "border-emerald-500 bg-emerald-50 text-emerald-800 font-bold"
                                  : "border-emerald-200 bg-emerald-50/40"
                              }`}
                            />
                            <span className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-emerald-600 pointer-events-none">%</span>
                          </div>
                        </div>
                        {parseFloat(item.desc) > 0 && (
                          <p className="text-[11px] text-emerald-700 font-bold bg-emerald-50 rounded px-1.5 py-0.5">
                            Queda {formatPrice(precioLineaConDesc(item))} c/u
                          </p>
                        )}
                        <div className="flex items-center gap-1">
                          <span className="text-xs sm:text-[10px] text-slate-500 sm:text-slate-400 w-16 sm:w-12 sm:text-right">Cant. ×</span>
                          <input
                            type="number"
                            min="1"
                            value={item.quantity}
                            onChange={(e) => updateEditQty(idx, e.target.value)}
                            className="flex-1 sm:flex-none sm:w-24 text-right border border-slate-300 rounded-lg px-2 py-2 sm:py-1 text-base sm:text-sm"
                          />
                        </div>
                      </div>
                      <button
                        onClick={() => removeEditItem(idx)}
                        className="flex-shrink-0 w-7 h-7 flex items-center justify-center rounded-lg text-red-400 hover:bg-red-50 hover:text-red-600 transition-colors"
                        title="Eliminar"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                  {editItems.length === 0 && (
                    <p className="text-center text-sm text-slate-400 py-4">Sin productos — agregá al menos uno</p>
                  )}
                </div>

                {/* Buscador de productos para agregar */}
                <div className="relative">
                  <input
                    type="text"
                    value={productSearch}
                    onChange={(e) => handleProductSearch(e.target.value)}
                    placeholder="Buscar producto para agregar..."
                    className="w-full border border-slate-300 rounded-xl px-4 py-2.5 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-orange-400"
                  />
                  {searching && (
                    <div className="absolute right-3 top-2.5">
                      <span className="w-4 h-4 border-2 border-orange-400 border-t-transparent rounded-full animate-spin inline-block" />
                    </div>
                  )}
                  {searchError && !searching && (
                    <LoadErrorRetry compact className="mt-1" message="No se pudo buscar el producto" onRetry={() => handleProductSearch(productSearch)} />
                  )}
                  {searchResults.length > 0 && (
                    <div className="absolute z-20 top-full left-0 right-0 bg-white border border-slate-200 rounded-xl shadow-lg mt-1 overflow-hidden max-h-52 overflow-y-auto">
                      {searchResults.map((p) => (
                        <button
                          key={p.id}
                          onClick={() => addEditProduct(p)}
                          className="w-full flex items-center gap-3 px-4 py-2.5 hover:bg-slate-50 text-left text-sm transition-colors"
                        >
                          {p.images?.[0] ? (
                            <img src={getImageUrl(p.images[0])} alt="" className="w-8 h-8 object-contain rounded border border-slate-200 flex-shrink-0" />
                          ) : (
                            <div className="w-8 h-8 bg-slate-100 rounded flex-shrink-0 flex items-center justify-center text-slate-400">📦</div>
                          )}
                          <div className="flex-1 min-w-0">
                            <p className="font-medium text-slate-800 truncate">{p.name}</p>
                            <p className="text-xs text-slate-400">{formatPrice(priceParts(p, null, order?.customerType === "MAYORISTA").price)}</p>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Fecha de la venta (14/12/2026): con esta la cuenta el Dashboard. Se cambia el día; la hora queda. */}
                <div className="flex items-end gap-2 mt-4 pt-4 border-t border-slate-100">
                  <div>
                    <label className="block text-xs font-bold text-slate-600 mb-1">📅 Fecha y hora</label>
                    <div className="flex gap-2">
                      <input
                        type="date"
                        value={editDate}
                        max={localDay()}
                        onChange={(e) => setEditDate(e.target.value)}
                        aria-label="Fecha de la venta"
                        className="w-40 px-3 py-2 border border-slate-300 rounded-lg text-sm"
                      />
                      <input
                        type="time"
                        value={editTime}
                        onChange={(e) => setEditTime(e.target.value)}
                        aria-label="Hora de la venta"
                        className="w-[7.5rem] px-3 py-2 border border-slate-300 rounded-lg text-sm"
                      />
                    </div>
                  </div>
                  <p className="text-xs text-slate-400 pb-2.5">Cuándo fue la venta. Con esta fecha cuenta en el Dashboard.</p>
                </div>

                {/* Descuento sobre todo el pedido */}
                <div className="flex items-end gap-2 mt-4 pt-4 border-t border-slate-100">
                  <div className="w-40">
                    <label className="block text-xs font-bold text-emerald-700 mb-1">🏷 Descuento general</label>
                    <select
                      value={editDiscount.type}
                      onChange={(e) => setEditDiscount((d) => ({ ...d, type: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm"
                    >
                      <option value="PERCENTAGE">Porcentaje (%)</option>
                      <option value="FIXED">Monto fijo ($)</option>
                    </select>
                  </div>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={editDiscount.value}
                    onChange={(e) => setEditDiscount((d) => ({ ...d, value: e.target.value }))}
                    placeholder={editDiscount.type === "PERCENTAGE" ? "0 %" : "$ 0"}
                    className="w-32 px-3 py-2 border border-slate-300 rounded-lg text-sm"
                  />
                  <p className="text-xs text-slate-400 pb-2.5">Además del descuento de cada producto. Vacío = sin descuento.</p>
                </div>

                {/* IVA, como en el checkout y la venta a mano: solo en pedidos mayoristas (sus precios son
                    sin IVA). Arranca tildada si el pedido ya tenía IVA; destildarla lo saca. */}
                {order.customerType === "MAYORISTA" && (
                  <label className="flex items-start gap-2 mt-3 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={editInvoice}
                      onChange={(e) => setEditInvoice(e.target.checked)}
                      className="mt-0.5 w-4 h-4 accent-blue-600"
                    />
                    <span className="text-sm">
                      <span className="font-bold text-slate-800">🧾 Agregar IVA (factura)</span>
                      <span className="block text-xs text-slate-400">
                        Se suma el IVA de cada producto (21% o 10,5%) sobre el precio ya descontado.
                      </span>
                    </span>
                  </label>
                )}

                {/* Promo por monto (Black Friday): se ve si el pedido ya la tiene (para poder sacarla) o si
                    hay una vigente para este tipo de cliente (para agregarla, ej. una venta por WhatsApp). */}
                {/* 01/12/2026: si no se pudieron leer las promos vigentes se avisa (antes la casilla no
                    aparecía en un pedido sin promo, como si no hubiera ninguna vigente) */}
                {promosError && !order.promoRule && (
                  <LoadErrorRetry compact className="mt-3" message="No se pudieron leer las promos vigentes" onRetry={reloadPromos} />
                )}
                {(order.promoRule || livePromos.some((p) => promoAppliesTo(p, order.customerType))) && (
                  <label className="flex items-start gap-2 mt-3 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={editPromo}
                      onChange={(e) => setEditPromo(e.target.checked)}
                      className="mt-0.5 w-4 h-4 accent-emerald-600"
                    />
                    <span className="text-sm">
                      <span className="font-bold text-slate-800">
                        🎉 Aplicar promo {order.promoRule?.name || livePromos.find((p) => promoAppliesTo(p, order.customerType))?.name}
                      </span>
                      <span className="block text-xs text-slate-400">
                        {order.promoRule
                          ? "El pedido sigue con los escalones de cuando se aplicó; el % se recalcula con el total nuevo."
                          : "Se aplica el escalón que alcance el total de productos (sin envío)."}
                      </span>
                    </span>
                  </label>
                )}

                {/* Total estimado + botón guardar */}
                <div className="border-t border-slate-200 pt-3 flex items-center justify-between">
                  <div className="text-sm text-slate-500">
                    Total estimado:{" "}
                    {/* Separado por moneda: si la edición mezcla pesos y dólares se muestran los dos
                        montos, nunca sumados entre sí. */}
                    {(() => {
                      // ars/usd = subtotales ya con el descuento de cada línea (sobre estos se
                      // calcula el descuento general). listaArs/listaUsd = los mismos a precio de
                      // lista, para poder mostrar cuánto se descontó en total.
                      const sum = (cur) => editItems
                        .filter((i) => (i.currency || "ARS") === cur)
                        .reduce((s, i) => s + precioLineaConDesc(i) * parseInt(i.quantity || 0), 0);
                      const sumLista = (cur) => editItems
                        .filter((i) => (i.currency || "ARS") === cur)
                        .reduce((s, i) => s + (parseFloat(i.price) || 0) * parseInt(i.quantity || 0), 0);
                      const ars = sum("ARS");
                      const usd = sum("USD");
                      const listaArs = sumLista("ARS");
                      const listaUsd = sumLista("USD");
                      const anyUsd = editItems.some((i) => (i.currency || "ARS") === "USD");
                      // Promo por monto: va primero, sobre los pesos (mismo orden que el servidor). Con los
                      // escalones que ya tenía el pedido o, si se le agrega, la vigente que más da.
                      // Si la promo es para algunos productos (productIds, guardados en el pedido o los de la
                      // vigente), se mide y se descuenta solo sobre esos. Antes: siempre sobre todos los pesos.
                      let pPct = 0;
                      let pBase = 0;
                      if (editPromo) {
                        // Antes: sin el .map. Ahora con los escalones del tipo de cliente del pedido (una promo
                        // para los dos puede tener otros para mayoristas; promoForCustomer, 25/11/2026).
                        const reglas = order.promoRule ? [order.promoRule] : livePromos.filter((p) => promoAppliesTo(p, order.customerType)).map((p) => promoForCustomer(p, order.customerType));
                        const lineas = editItems.map((i) => ({ productId: i.productId, price: precioLineaConDesc(i), quantity: parseInt(i.quantity || 0), currency: i.currency }));
                        for (const r of reglas) {
                          const base = Array.isArray(r.productIds) ? promoBaseAmount(lineas, r.productIds) : ars;
                          const pct = promoTierFor(r.tiers, base)?.percent || 0;
                          if (pct > pPct) { pPct = pct; pBase = base; }
                        }
                      }
                      const pArs = Math.round(pBase * pPct) / 100;
                      const arsTrasPromo = Math.max(0, ars - pArs);
                      // Descuento general sobre lo que quedó (mismo criterio que el backend: el % va
                      // a las dos monedas, el monto fijo está en pesos y solo baja los pesos).
                      const v = parseFloat(editDiscount.value) || 0;
                      const esPct = editDiscount.type === "PERCENTAGE";
                      // Antes (sin la promo): const dArs = v > 0 ? (esPct ? Math.round(ars * Math.min(100, v)) / 100 : Math.min(v, ars)) : 0;
                      const dArs = v > 0 ? (esPct ? Math.round(arsTrasPromo * Math.min(100, v)) / 100 : Math.min(v, arsTrasPromo)) : 0;
                      const dUsd = v > 0 && esPct ? Math.round(usd * Math.min(100, v)) / 100 : 0;
                      // Descuento total = lo de cada producto + el general
                      // IVA (casilla "Agregar IVA"): misma cuenta que el servidor — cada línea con la alícuota
                      // de su producto (los libres al 21%) sobre su base bajada por el descuento general.
                      const conIva = order.customerType === "MAYORISTA" && editInvoice;
                      const ivaDe = (cur, sub, desc) => {
                        if (!conIva || sub <= 0) return 0;
                        const factor = (sub - desc) / sub;
                        const sumIva = editItems
                          .filter((i) => (i.currency || "ARS") === cur)
                          .reduce((s, i) => s + Math.round(precioLineaConDesc(i) * parseInt(i.quantity || 0) * factor * (i.ivaRate ?? 21)) / 100, 0);
                        return Math.round(sumIva * 100) / 100;
                      };
                      // Antes: const ivaArs = ivaDe("ARS", ars, dArs); — la promo también baja la base del IVA
                      const ivaArs = ivaDe("ARS", ars, pArs + dArs);
                      const ivaUsd = ivaDe("USD", usd, dUsd);
                      // Antes: const descTotalArs = (listaArs - ars) + dArs;
                      const descTotalArs = (listaArs - ars) + pArs + dArs;
                      const descTotalUsd = (listaUsd - usd) + dUsd;
                      return (
                        <span className="font-bold text-slate-800">
                          {descTotalArs > 0 || descTotalUsd > 0 ? (
                            <span className="block text-[11px] font-normal text-slate-500">
                              Subtotal {formatPrice(listaArs)}{anyUsd && ` + ${formatPriceWithCurrency(listaUsd, "USD")}`} ·
                              <span className="text-emerald-600 font-semibold"> −{formatPrice(descTotalArs)}{descTotalUsd > 0 && ` / −${formatPriceWithCurrency(descTotalUsd, "USD")}`}</span>
                            </span>
                          ) : null}
                          {conIva && (ivaArs > 0 || ivaUsd > 0) && (
                            <span className="block text-[11px] font-normal text-slate-500">
                              IVA +{formatPrice(ivaArs)}{ivaUsd > 0 && ` / +${formatPriceWithCurrency(ivaUsd, "USD")}`}
                            </span>
                          )}
                          {/* El envío se mantiene al modificar el pedido: va en el total */}
                          {/* Antes: formatPrice(Math.max(0, ars - dArs) + ivaArs + ...) — ahora también sin la promo */}
                          {(!anyUsd || ars > 0 || order.shippingCost > 0) && formatPrice(Math.max(0, ars - pArs - dArs) + ivaArs + (order.shippingCost || 0))}
                          {(!anyUsd || ars > 0 || order.shippingCost > 0) && anyUsd && " + "}
                          {anyUsd && formatPriceWithCurrency(Math.max(0, usd - dUsd) + ivaUsd, "USD")}
                        </span>
                      );
                    })()}
                  </div>
                  <button
                    onClick={handleSaveEdit}
                    disabled={savingEdit || editItems.length === 0}
                    className="flex items-center gap-2 px-5 py-2 bg-orange-500 hover:bg-orange-600 text-white text-sm font-bold rounded-xl disabled:opacity-50 transition-colors"
                  >
                    {savingEdit && <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />}
                    Guardar modificación
                  </button>
                </div>
              </div>
            ) : (
              <div className="bg-white rounded-2xl border border-slate-200 p-5">
                <div className="flex items-center justify-between mb-4">
                  <h2 className="font-bold text-slate-800 text-base">
                    {showOriginal ? "Pedido original" : "Productos"} ({showOriginal ? originalItems.length : (order.items || []).length})
                  </h2>
                  <div className="flex items-center gap-3 flex-wrap justify-end">
                    {!showOriginal && renderSortSelect()}
                    {order.isModified && originalItems.length > 0 && (
                      <button
                        onClick={() => setShowOriginal((v) => !v)}
                        className="text-xs text-orange-600 hover:text-orange-800 underline"
                      >
                        {showOriginal ? "Ver versión actual" : "Ver pedido original"}
                      </button>
                    )}
                  </div>
                </div>

                {/* Banner de pedido original */}
                {showOriginal && originalItems.length > 0 && (
                  <div className="mb-4 p-3 bg-orange-50 border border-orange-200 rounded-xl text-xs text-orange-700 font-medium">
                    📋 Versión original antes de la modificación
                  </div>
                )}

                <div className="space-y-3">
                  {/* Antes: (order.items || []) en el orden en que se cargaron. Ahora según "Ordenar por". */}
                  {(showOriginal ? originalItems : sortOrderItems(order.items, itemSort)).map((item, idx) => {
                    const img = showOriginal ? item.image : item.product?.images?.[0];
                    const name = showOriginal ? item.name : (item.product?.name || "Producto eliminado");
                    return (
                      <div key={showOriginal ? idx : item.id} className="flex items-center gap-4 p-3 bg-slate-50 rounded-xl">
                        <div className="w-14 h-14 rounded-xl overflow-hidden bg-white border border-slate-200 flex-shrink-0">
                          {img ? (
                            <img src={getImageUrl(img)} alt="" className="w-full h-full object-contain p-1" />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-xl text-slate-300">📦</div>
                          )}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="font-semibold text-slate-800 text-sm">{name}</p>
                          {!showOriginal && item.variantLabel && item.variantLabel.split(" | ").map((v, vi) => (
                            <p key={vi} className="text-xs text-blue-600 font-medium mt-0.5">{v}</p>
                          ))}
                          {itemSku(item) && <p className="text-[11px] text-slate-500 mt-0.5">SKU: {itemSku(item)}</p>}
                          {/* La moneda sale de la línea (snapshot de la venta). En la vista del pedido
                              original el snapshot viejo puede no tenerla → cae a ARS, que es lo que
                              era antes de que existiera el selector de moneda. */}
                          {/* Con descuento en la línea: precio de lista tachado, el cobrado en verde y el %.
                              Antes solo mostraba el precio final, sin rastro del descuento. */}
                          <p className="text-xs text-slate-400 mt-0.5">
                            {lineDiscountPct(item) != null && (
                              <span className="line-through mr-1">{formatPriceWithCurrency(item.listPrice, item.currency)}</span>
                            )}
                            <span className={lineDiscountPct(item) != null ? "text-green-600 font-semibold" : ""}>
                              {formatPriceWithCurrency(item.price, item.currency)}
                            </span>
                            {" "}× {item.quantity}
                            {lineDiscountPct(item) != null && (
                              <span className="ml-1.5 px-1.5 py-0.5 rounded bg-green-100 text-green-700 font-bold text-[10px]">
                                -{String(lineDiscountPct(item)).replace(".", ",")}%
                              </span>
                            )}
                          </p>
                          {/* Proveedor de la línea (el elegido para este pedido, o el de siempre) */}
                          {!showOriginal && itemSupplier(item) && (
                            <p className="text-[11px] text-slate-500 mt-0.5">
                              🏭 {itemSupplier(item).name}
                              {item.supplier && <span className="text-blue-600"> · elegido para este pedido</span>}
                            </p>
                          )}
                        </div>
                        <p className="font-bold text-slate-800 text-sm flex-shrink-0">
                          {formatPriceWithCurrency(item.price * item.quantity, item.currency)}
                        </p>
                      </div>
                    );
                  })}
                </div>

                {/* Totales — vista original */}
                {showOriginal && (
                  <div className="mt-4 pt-4 border-t border-slate-200 space-y-2">
                    <div className="flex justify-between text-sm text-slate-500">
                      <span>Subtotal original</span>
                      <span>{formatPrice(subtotalOriginal)}</span>
                    </div>
                    {originalDiscount > 0 && (
                      <div className="flex justify-between text-sm text-green-700 font-medium">
                        <span>Cupón {order.coupon?.code && <span className="font-mono text-xs bg-green-100 px-1.5 py-0.5 rounded">{order.coupon.code}</span>}</span>
                        <span>−{formatPrice(originalDiscount)}</span>
                      </div>
                    )}
                    {isMayorista && originalIva > 0 && (
                      <div className="flex justify-between text-sm text-slate-500">
                        <span>IVA {!isSnapObj && <span className="text-xs text-slate-400">(estimado)</span>}</span>
                        <span>+{formatPrice(originalIva)}</span>
                      </div>
                    )}
                    {originalShipping > 0 && (
                      <div className="flex justify-between text-sm text-slate-500">
                        <span>Envío</span>
                        <span>+{formatPrice(originalShipping)}</span>
                      </div>
                    )}
                    <div className="flex justify-between font-bold text-lg text-slate-900 pt-2 border-t border-slate-200">
                      <span>Total original</span>
                      <span>{formatPrice(originalTotal)}</span>
                    </div>
                  </div>
                )}

                {/* Totales — vista actual */}
                {!showOriginal && (
                  <div className="mt-4 pt-4 border-t border-slate-200 space-y-2">
                    {/* Cada renglón muestra las dos monedas cuando el pedido las mezcla. Antes todos
                        usaban formatPrice() a secas, o sea que un pedido mixto mostraba el descuento
                        y el IVA de los dólares con el signo "$" de pesos. */}
                    {(discount > 0 || iva > 0 || T.usd.discount > 0 || T.usd.iva > 0 || T.ars.shipping > 0) && (
                      <div className="flex justify-between items-start text-sm text-slate-500">
                        <span>Subtotal</span>
                        {moneyPair(subtotal, T.usd.subtotal)}
                      </div>
                    )}
                    {/* Antes este renglón decía siempre "Cupón" y sumaba todos los descuentos ahí,
                        aunque el pedido no tuviera cupón: ahora se separa lo que se rebajó producto
                        por producto, el cupón y el descuento general de la venta. */}
                    {(T.ars.line > 0 || T.usd.line > 0) && (
                      <div className="flex justify-between items-start text-sm text-green-700 font-medium">
                        <span>Descuento en productos</span>
                        {moneyPair(T.ars.line, T.usd.line, { prefix: "−" })}
                      </div>
                    )}
                    {/* Descuento por monto (Black Friday): solo en pesos */}
                    {T.ars.promo > 0 && (
                      <div className="flex justify-between items-start text-sm text-green-700 font-medium">
                        <span>🎉 {promoLabel(order)}</span>
                        <span>−{formatPrice(T.ars.promo)}</span>
                      </div>
                    )}
                    {(T.ars.manual > 0 || T.usd.manual > 0) && (
                      <div className="flex justify-between items-start text-sm text-green-700 font-medium">
                        <span>
                          Descuento general
                          {order.manualDiscountType === "PERCENTAGE" && order.manualDiscountValue
                            ? ` (${order.manualDiscountValue}%)` : ""}
                        </span>
                        {moneyPair(T.ars.manual, T.usd.manual, { prefix: "−" })}
                      </div>
                    )}
                    {(T.ars.coupon > 0 || T.usd.coupon > 0) && (
                      <div className="flex justify-between items-start text-sm text-green-700 font-medium">
                        <span>
                          Cupón{" "}
                          {order.coupon?.code && (
                            <span className="font-mono text-xs tracking-widest bg-green-100 px-1.5 py-0.5 rounded">
                              {order.coupon.code}
                            </span>
                          )}
                        </span>
                        {moneyPair(T.ars.coupon, T.usd.coupon, { prefix: "−" })}
                      </div>
                    )}
                    {isMayorista && (iva > 0 || T.usd.iva > 0) && (
                      <div className="flex justify-between items-start text-sm text-slate-500">
                        <span>IVA</span>
                        {moneyPair(iva, T.usd.iva, { prefix: "+" })}
                      </div>
                    )}
                    {T.ars.shipping > 0 && (
                      <div className="flex justify-between items-start text-sm text-slate-500">
                        <span>Envío</span>
                        <span>+{formatPrice(T.ars.shipping)}</span>
                      </div>
                    )}
                    <div className="flex justify-between items-start font-bold text-lg text-slate-900 pt-2 border-t border-slate-200">
                      <span>Total</span>
                      {moneyPair(saleArs, totalUsd)}
                    </div>

                    {/* ── Costo y ganancia — SOLO ADMIN ──────────────────────────────────────
                        Este bloque no existe en ninguna vista del cliente (OrderDetail.jsx /
                        OrderHistory.jsx) ni en la impresión del pedido. Si se toca este archivo,
                        NO copiar estas líneas a esas vistas. */}
                    {hasCostData && (
                      <div className="mt-3 pt-3 border-t border-dashed border-slate-300 space-y-2">
                        <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                          <svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                          </svg>
                          Solo visible para el admin
                        </div>
                        {/* Aviso de costo incompleto: los ítems sin costo suman 0, así que la
                            ganancia de abajo es MAYOR que la real. Se nombran los productos para
                            saber a cuál hay que cargarle el costo. */}
                        {costoParcial && (
                          <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
                            <p className="font-bold">
                              ⚠ {itemsSinCosto.length} de {(order.items || []).length} productos sin costo cargado
                            </p>
                            <ul className="mt-1 ml-4 list-disc space-y-0.5 text-amber-800">
                              {itemsSinCosto.map((i) => (
                                <li key={i.id}>
                                  {i.product?.name || i.productName || "Producto"}
                                  {i.variantLabel && <span className="text-amber-700"> ({i.variantLabel})</span>}
                                </li>
                              ))}
                            </ul>
                            <p className="mt-1.5">
                              Cuentan como costo $0, así que la ganancia real es <strong>menor</strong> que la de
                              abajo. Cargalos con <strong>Modificar pedido</strong> para que el número cierre.
                            </p>
                          </div>
                        )}
                        {/* Costo mayor que el precio de venta (26/11/2026, ver utils/costCheck.js) */}
                        {itemsBajoCosto.length > 0 && (
                          <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-900">
                            <p className="font-bold">
                              ⚠ {itemsBajoCosto.length === 1 ? "1 producto tiene" : `${itemsBajoCosto.length} productos tienen`} el costo mayor que el precio de venta
                            </p>
                            <ul className="mt-1 ml-4 list-disc space-y-0.5 text-red-800">
                              {itemsBajoCosto.map(({ item: i, hit }) => {
                                const cur = isUsdItem(i) ? "USD" : "ARS";
                                return (
                                  <li key={i.id}>
                                    {i.product?.name || i.productName || "Producto"}
                                    {i.variantLabel && <span className="text-red-700"> ({i.variantLabel})</span>}
                                    {": "}costo {formatPriceWithCurrency(hit.cost, cur)}, se vende a {formatPriceWithCurrency(hit.price, cur)}
                                    {hit.ceroDeMas && <strong> ¿un cero de más?</strong>}
                                  </li>
                                );
                              })}
                            </ul>
                            <p className="mt-1.5">
                              Si es un error de carga, la ganancia de abajo da <strong>menos</strong> de lo real. Corregilo con{" "}
                              <strong>Modificar pedido</strong> (y en la ficha del producto, para las próximas ventas).
                            </p>
                          </div>
                        )}
                        <div className="flex justify-between items-start text-sm text-slate-600">
                          <span>Costo{costoParcial && <span className="text-amber-700 font-semibold"> (incompleto)</span>}</span>
                          {moneyPair(costArs, costUsd, { prefix: "−" })}
                        </div>
                        <div className="flex justify-between items-start font-bold text-lg pt-2 border-t border-slate-200">
                          <span className="text-slate-900">
                            Ganancia
                            {/* El IVA no es ganancia: se le cobra al cliente y se le gira a ARCA.
                                Se aclara en pantalla para que se entienda por qué la ganancia no da
                                Total − Costo cuando el pedido lleva factura. */}
                            {hayIva && <span className="block text-xs font-normal text-slate-500">no incluye IVA</span>}
                            {costoParcial && <span className="block text-xs font-semibold text-amber-700">máximo estimado</span>}
                          </span>
                          {moneyPair(profitArs, profitUsd, {
                            arsClass: profitArs >= 0 ? "text-green-700" : "text-red-600",
                            usdClass: profitUsd >= 0 ? "text-green-700" : "text-red-600",
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Columna derecha: controles de estado */}
          <div className="space-y-5">

            {/* Estado de pago */}
            <div className="bg-white rounded-2xl border border-slate-200 p-5">
              <h2 className="font-bold text-slate-800 text-sm mb-3">Estado de pago</h2>
              <div className="grid grid-cols-1 gap-2">
                {Object.entries(STATUS_CONFIG).map(([value, config]) => (
                  <button
                    key={value}
                    onClick={() => handleStatusChange(value)}
                    className={`py-2 px-3 rounded-xl text-sm font-semibold transition-colors text-left flex items-center gap-2 ${
                      order.status === value
                        ? config.color + " ring-2 ring-offset-1"
                        : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                    }`}
                  >
                    <span>{config.icon}</span>
                    <span>{config.label}</span>
                    {order.status === value && <span className="ml-auto text-xs opacity-70">● Actual</span>}
                  </button>
                ))}
              </div>
            </div>

            {/* Método de pago */}
            <div className="bg-white rounded-2xl border border-slate-200 p-5">
              <h2 className="font-bold text-slate-800 text-sm mb-3">Método de pago</h2>
              <div className="grid grid-cols-1 gap-2">
                {Object.entries(PAYMENT_LABEL).map(([value, config]) => (
                  <button
                    key={value}
                    onClick={() => handleUpdateFields({ paymentMethod: value })}
                    disabled={updatingFields}
                    className={`py-2 px-3 rounded-xl text-sm font-semibold transition-colors text-left flex items-center gap-2 disabled:opacity-50 ${
                      order.paymentMethod === value
                        ? "bg-indigo-600 text-white ring-2 ring-offset-1 ring-indigo-400"
                        : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                    }`}
                  >
                    <span>{config.icon}</span>
                    <span>{config.label}</span>
                    {order.paymentMethod === value && <span className="ml-auto text-xs opacity-70">● Actual</span>}
                  </button>
                ))}
              </div>
            </div>

            {/* Método de entrega — editable (con confirm para evitar cambios accidentales) */}
            <div className="bg-white rounded-2xl border border-slate-200 p-5">
              <h2 className="font-bold text-slate-800 text-sm mb-3">Método de entrega</h2>
              <div className="grid grid-cols-1 gap-2">
                {Object.entries(SHIPPING_LABEL).map(([value, config]) => (
                  <button
                    key={value}
                    onClick={() => handleShippingChange(value)}
                    disabled={updatingFields}
                    className={`py-2 px-3 rounded-xl text-sm font-semibold transition-colors text-left flex items-center gap-2 disabled:opacity-50 ${
                      order.shippingMethod === value
                        ? "bg-orange-500 text-white ring-2 ring-offset-1 ring-orange-400"
                        : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                    }`}
                  >
                    <span>{config.icon}</span>
                    <span>{config.label}</span>
                    {order.shippingMethod === value && <span className="ml-auto text-xs opacity-70">● Actual</span>}
                  </button>
                ))}
              </div>
            </div>

            {/* Envío a domicilio: dirección que cargó el cliente, zona y día, y el costo */}
            {order.shippingMethod !== "RETIRO" && (
              <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3">
                <h2 className="font-bold text-slate-800 text-sm">Datos del envío</h2>
                {deliveryAddress ? (
                  <div className="text-sm text-slate-700 space-y-0.5">
                    {shippingAddressLines(deliveryAddress).map((line) => <p key={line}>{line}</p>)}
                    {deliveryAddress.zoneName && (
                      <p className="font-semibold text-slate-800 pt-1">🛵 {deliveryAddress.zoneName}</p>
                    )}
                    {deliveryAddress.deliveryDate && (
                      <p className="font-semibold text-slate-800">Entrega estimada: {formatDeliveryDate(deliveryAddress.deliveryDate)}</p>
                    )}
                    {deliveryAddress.reviewCity && (
                      <p className="mt-2 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                        ⚠ La localidad no figura para ese código postal: revisá que la zona y el precio sean los correctos.
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="text-sm text-slate-500">El cliente no cargó dirección: coordinala por WhatsApp.</p>
                )}
                <div>
                  <label htmlFor="shipping-cost" className="block text-xs text-slate-500 mb-1">
                    Costo de envío (se suma al total)
                  </label>
                  <div className="flex gap-2">
                    <input
                      id="shipping-cost"
                      type="number"
                      min="0"
                      value={shippingCostInput ?? (order.shippingCost || 0)}
                      onChange={(e) => setShippingCostInput(e.target.value)}
                      className="flex-1 min-w-0 border border-slate-300 rounded-lg px-3 py-1.5 text-sm bg-white"
                    />
                    <button
                      onClick={handleSaveShippingCost}
                      disabled={updatingFields || shippingCostInput === null}
                      className="px-3 py-1.5 bg-slate-700 hover:bg-slate-800 text-white text-xs font-semibold rounded-lg disabled:opacity-50 transition-colors"
                    >
                      Guardar
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Sección MiCorreo — solo si el método es Correo Argentino */}
            {order.shippingMethod === "CORREO_ARGENTINO" && (
              <div className="bg-red-50 border border-red-200 rounded-2xl p-5 space-y-3">
                <h2 className="font-bold text-slate-800 text-sm">📮 Correo Argentino</h2>

                {/* Tracking existente */}
                {order.trackingNumber && (
                  <div className="bg-white border border-red-200 rounded-lg px-3 py-2 text-sm">
                    <span className="text-slate-500">Tracking: </span>
                    <span className="font-mono font-bold text-slate-800">{order.trackingNumber}</span>
                  </div>
                )}

                {/* Generar envío */}
                {!order.shippingImported && (
                  <button
                    onClick={handleGenerateShipping}
                    disabled={generatingShipping}
                    className="w-full flex items-center justify-center gap-2 py-2 px-4 bg-red-600 hover:bg-red-700 text-white text-sm font-semibold rounded-xl disabled:opacity-60 transition-colors"
                  >
                    {generatingShipping
                      ? <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      : "📮"}
                    {generatingShipping ? "Generando..." : "Generar envío en MiCorreo"}
                  </button>
                )}

                {/* Tracking manual */}
                <div className="space-y-1.5">
                  <p className="text-xs text-slate-500">
                    {order.shippingImported ? "Actualizar tracking:" : "Ingresar tracking manual:"}
                  </p>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={trackingInput}
                      onChange={(e) => setTrackingInput(e.target.value)}
                      placeholder="Número de seguimiento"
                      className="flex-1 border border-slate-300 rounded-lg px-3 py-1.5 text-sm font-mono bg-white"
                    />
                    <button
                      onClick={handleSaveTracking}
                      disabled={!trackingInput.trim() || savingTracking}
                      className="px-3 py-1.5 bg-slate-700 hover:bg-slate-800 text-white text-xs font-semibold rounded-lg disabled:opacity-50 transition-colors"
                    >
                      {savingTracking ? "..." : "Guardar"}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Estado de pedido (fulfillment) */}
            <div className="bg-white rounded-2xl border border-slate-200 p-5">
              <h2 className="font-bold text-slate-800 text-sm mb-3">Estado del pedido</h2>
              <div className="space-y-2">
                {fulfillmentStages.map((stage, idx) => {
                  const isActive = stage.value === fulfillmentCurrent;
                  const isPast = idx < fulfillmentCurrentIdx;
                  return (
                    <button
                      key={stage.value}
                      onClick={() => handleUpdateFields({ fulfillmentStatus: stage.value })}
                      disabled={updatingFields}
                      className={`w-full flex items-center gap-3 py-2.5 px-4 rounded-xl text-sm font-semibold transition-colors disabled:opacity-50 ${
                        isActive
                          ? stage.color + " ring-2 ring-offset-1 ring-blue-400"
                          : isPast
                          ? "bg-slate-50 text-slate-400"
                          : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                      }`}
                    >
                      <span>{stage.icon}</span>
                      <span className="flex-1 text-left">{stage.label}</span>
                      {isActive && <span className="text-xs opacity-70">● Actual</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Modal: ¿aplicar el nuevo costo y/o proveedor también al producto (próximos pedidos)?
          Antes preguntaba solo por el costo. Es una sola respuesta para los dos. */}
      {costModal?.open && (() => {
        const que = costModal.cost && costModal.supplier ? "el costo y el proveedor" : costModal.supplier ? "el proveedor" : "el costo";
        return (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 backdrop-blur-sm">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6 space-y-4">
            <h2 className="text-lg font-bold text-slate-800">Cambiaste {que}</h2>
            <p className="text-sm text-slate-600">
              ¿Querés actualizar también <strong>{que} del producto</strong> para los próximos pedidos?
            </p>
            <ul className="text-xs text-slate-500 list-disc pl-5 space-y-1">
              <li><strong>Sí:</strong> se actualiza {que} del producto. Lo usarán este pedido y los próximos{costModal.cost ? "; los pedidos anteriores quedan con su costo" : ""}.</li>
              <li><strong>No:</strong> el cambio se aplica solo a este pedido.</li>
            </ul>
            <div className="flex gap-3 justify-end pt-2">
              <button
                type="button"
                onClick={() => doSaveEdit(false)}
                disabled={savingEdit}
                className="px-4 py-2 border border-slate-300 rounded-xl text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                No, solo este pedido
              </button>
              <button
                type="button"
                onClick={() => doSaveEdit(true)}
                disabled={savingEdit}
                className="px-5 py-2 bg-blue-600 text-white text-sm font-semibold rounded-xl hover:bg-blue-700 disabled:opacity-50 transition-colors"
              >
                Sí, actualizar el producto
              </button>
            </div>
            <button
              type="button"
              onClick={() => setCostModal(null)}
              disabled={savingEdit}
              className="w-full text-center text-xs text-slate-400 hover:text-slate-600 pt-1"
            >
              Cancelar
            </button>
          </div>
        </div>
        );
      })()}

      {/* Modal: ¿la hoja impresa lleva los precios? */}
      {printAsk && (
        <PrintPricesModal
          title={`Imprimir ${order.paymentMethod === "COTIZACION" ? "cotización" : "orden"} #${order.id}`}
          onCancel={() => setPrintAsk(false)}
          onChoose={(withPrices) => { printOrder(withPrices); setPrintAsk(false); }}
        />
      )}
      {labelModal && (
        <ShippingLabelModal
          initial={labelModal.initial}
          others={labelModal.others}
          fromOrder={labelModal.fromOrder}
          subtitle={`Pedido #${order.id} · ${order.customerName || ""}`}
          onClose={() => setLabelModal(null)}
        />
      )}
    </AdminLayout>
  );
}
