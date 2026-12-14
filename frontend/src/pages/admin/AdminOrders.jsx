import { useState, useEffect, useRef } from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import AdminLayout from "../../components/AdminLayout";
import PrintPricesModal from "../../components/admin/PrintPricesModal";
import { ordersApi, productsApi, customersApi, suppliersApi, variantsApi, getImageUrl } from "../../services/api";
import { useBadges } from "../../context/BadgeContext";
import toast from "react-hot-toast";
import { formatPrice as formatPriceWithCurrency } from "../../utils/formatPrice";
// promoLabel: nombre del descuento por monto del pedido ("Black Friday (10%)")
// Antes: import { getOrderTotals } from "../../utils/orderTotals";
import { getOrderTotals, promoLabel } from "../../utils/orderTotals";
import { costoSobrePrecio } from "../../utils/costCheck";
import { formatDeliveryDate } from "../../utils/shipping";
import { priceParts, activeOfferName } from "../../utils/productPrice";
import { photoSizeCss, photoSizeControlsHtml, PHOTO_SIZE_KEYS } from "../../utils/printPhotoSize";
import { locationCss, locationControlsHtml, LOCATION_KEYS } from "../../utils/printLocation";
import { sortOrderItems, loadOrderItemSort, itemSupplier } from "../../utils/orderItemSort";
// Descuento por monto (Black Friday): casilla "Aplicar promo" de la venta manual
// Antes: import { useCartPromos } from "../../hooks/useCartPromos"; (si fallaba, la casilla no aparecía)
import { useCartPromosState } from "../../hooks/useCartPromos";
// 01/12/2026: un pedido que falla se avisa con Reintentar en vez de verse como "no hay"
import LoadErrorRetry from "../../components/admin/LoadErrorRetry";
// Ventas de Mercado Libre intercaladas en Todos los pedidos (07/12/2026)
import { MlSaleRow, MlSalesBar, MlSaleModal, MlLabelsBar } from "../../components/admin/MlSales";
// Antes: import { saleMatches, saleRange, mergeRows, canPrintLabel } — las de intercalar ya no se usan (09/12/2026)
import { canPrintLabel, uncountedRange } from "../../utils/mlSales";
import { labelsFileName, keepPrintable, saveBlob, openPdf, blobErrorText } from "../../utils/mlLabels";
import { mlApi } from "../../services/api";
import { cartPromoSummary } from "../../utils/cartPromo";
// Datos del pedido en la hoja de impresión: escapados (el cliente escribe nombre, teléfono y nota)
import { escapeHtml as esc } from "../../utils/escapeHtml";
import { localDay, localTime } from "../../utils/localDate";

const STATUS_CONFIG = {
  PENDING:        { label: "Pendiente",           color: "bg-yellow-500 text-white",  icon: "⏳" },
  QUOTE_APPROVED: { label: "Aprobada (sin pagar)", color: "bg-teal-600 text-white",   icon: "💳" },
  PAYMENT_REVIEW: { label: "Revisión de pago",    color: "bg-blue-600 text-white",    icon: "🔍" },
  APPROVED:       { label: "Abonada",             color: "bg-green-600 text-white",   icon: "✅" },
  REJECTED:       { label: "Rechazada",           color: "bg-red-600 text-white",     icon: "❌" },
  CANCELLED:      { label: "Cancelada",           color: "bg-slate-500 text-white",   icon: "🚫" },
};

// Etiquetas para método de pago
const PAYMENT_LABEL = {
  EFECTIVO:      { label: "Efectivo",      icon: "💵" },
  TRANSFERENCIA: { label: "Transferencia", icon: "🏦" },
  MERCADOPAGO:   { label: "MercadoPago",   icon: "💳" },
  COTIZACION:    { label: "Cotización",    icon: "📋" },
  A_CONVENIR:    { label: "A convenir",    icon: "🤝" },
};

// Etiquetas para canal de venta
const CHANNEL_LABEL = {
  WEB:        { label: "Web",        icon: "🌐" },
  MOSTRADOR:  { label: "Mostrador",  icon: "🏪" },
  WHATSAPP:   { label: "WhatsApp",   icon: "💬" },
  INSTAGRAM:  { label: "Instagram",  icon: "📸" },
  TELEFONO:   { label: "Teléfono",   icon: "📞" },
  MERCADOLIBRE: { label: "Mercado Libre", icon: "🤝" }, // 07/12/2026: pedido del dueño
  MANUAL:     { label: "Manual",     icon: "✏️" },
  OTRO:       { label: "Otro",       icon: "📋" },
};

// Etiquetas para tipo de cliente
const TYPE_LABEL = {
  MINORISTA: { label: "Minorista", color: "bg-blue-600 text-white" },
  MAYORISTA: { label: "Mayorista", color: "bg-purple-600 text-white" },
};

// Etiquetas para método de entrega
const SHIPPING_LABEL = {
  RETIRO: { label: "Retiro",  icon: "🏪" },
  ENVIO:  { label: "Acordar", icon: "🚚" },
  // Faltaban: el listado los mostraba como "Retiro"
  CORREO_ARGENTINO: { label: "Correo", icon: "📮" },
  MOTO:   { label: "Moto",    icon: "🛵" },
};

export default function AdminOrders() {
  const { decrementBadge } = useBadges();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const tab = searchParams.get("tab") || "";
  const isCotizaciones = tab === "cotizaciones";
  // Ventas de Mercado Libre en su pestaña (09/12/2026, pedido del dueño). Antes iban intercaladas por fecha
  // con los pedidos de la web en "Todos los pedidos"; ahora cada una en la suya.
  const isMl = tab === "mercadolibre";

  const [orders, setOrders] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [loading, setLoading] = useState(true);
  // Falló la lista (no es "no hay órdenes") y número de pedido para descartar respuestas viejas (01/12/2026)
  const [ordersError, setOrdersError] = useState(false);
  const ordersSeq = useRef(0);
  const [filterStatus, setFilterStatus] = useState("");
  const [filterSearch, setFilterSearch] = useState("");
  const [filterSort, setFilterSort] = useState("desc"); // "desc" = más nuevo, "asc" = más viejo
  const [filterType, setFilterType] = useState("");     // "" | "MINORISTA" | "MAYORISTA"
  const [page, setPage] = useState(1);
  // IDs de órdenes seleccionadas para borrado masivo
  const [checkedIds, setCheckedIds] = useState([]);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  // Estado para edición inline de items en cotizaciones
  const [editingQty, setEditingQty]     = useState({}); // { [itemId]: string }
  const [editingPrice, setEditingPrice] = useState({}); // { [itemId]: string } — precio de LISTA
  // editingDesc: % de descuento de esa línea. El precio de arriba es el de lista y este lo baja;
  // lo que se guarda es el precio final + el de lista (para mostrarlo tachado al cliente).
  const [editingDesc, setEditingDesc]   = useState({}); // { [itemId]: string }
  // descGeneral: descuento sobre toda la cotización, por orden { [orderId]: { type, value } }
  const [descGeneral, setDescGeneral]   = useState({});
  const [savingDesc, setSavingDesc]     = useState(null);
  // Lo último que se mandó del descuento general, por orden: si el backend lo guardó ajustado (un %
  // arriba de 100 queda en 100), no se vuelve a mandar en cada vuelta del guardado automático.
  const descGeneralEnviado = useRef({});
  const [savingItem, setSavingItem]     = useState(null);
  // dirtyOrders: set de orderId que tuvieron cambios sin publicar al cliente
  const [dirtyOrders, setDirtyOrders] = useState(new Set());
  const [publishing, setPublishing]   = useState(null); // orderId que se está publicando
  const [noteModal, setNoteModal]     = useState(null); // { orderId, action: 'publish'|'approve' }
  const [noteText, setNoteText]       = useState("");
  // expandedOrders: set de orderId con el detalle abierto
  const [expandedOrders, setExpandedOrders] = useState(new Set());
  // Modal de confirmación para actualizar precio del producto en la BD
  const [priceUpdateConfirm, setPriceUpdateConfirm] = useState(null); // { productId, productName, newPrice }
  // Modal "¿con precios o sin precios?" antes de imprimir: { list: órdenes, title }
  const [printAsk, setPrintAsk] = useState(null);

  // Asignación de variantes en cotizaciones mayoristas
  const [variantPanelOpen, setVariantPanelOpen]     = useState({}); // { [itemId]: bool }
  const [variantOptionsCache, setVariantOptionsCache] = useState({}); // { [productId]: variants[] }
  const [variantAssignments, setVariantAssignments]  = useState({}); // { [itemId]: [{variantId, quantity}] }
  const [priceUpdateTarget, setPriceUpdateTarget] = useState("minorista"); // "minorista" | "mayorista" | "ambos"
  const [updatingProductPrice, setUpdatingProductPrice] = useState(false);
  // ── Vista de cotizaciones: proveedor por ítem + agregar producto ─────────────
  const [suppliers, setSuppliers] = useState([]);           // lista para el select de proveedor
  const [suppliersError, setSuppliersError] = useState(false); // falló la lista (no es "no hay")
  const [savingSupplier, setSavingSupplier] = useState(null); // id de la línea en guardado (antes: productId)
  // addProductSel: { [orderId]: { product, search, quantity } } — buscador de "agregar producto"
  const [addProductSel, setAddProductSel] = useState({});
  const [addingProduct, setAddingProduct] = useState(null);   // orderId en guardado

  // ── Orden FIJO de los ítems dentro de cada cotización ────────────────────────
  // itemOrderRef: { [orderId]: [itemId, ...] } — se calcula UNA sola vez por orden (agrupando por
  // proveedor) y después queda congelado. Antes la lista se re-ordenaba en cada render, así que al
  // cambiar una cantidad, un precio o el proveedor, el producto editado "saltaba" de lugar.
  // Los ítems nuevos se agregan al final; los eliminados salen solos.
  const itemOrderRef = useRef({});

  // Criterio del orden INICIAL: por proveedor (los sin proveedor al final) y, dentro del mismo
  // proveedor, alfabético por nombre de producto. Es el mismo que usaba el render antes.
  // Proveedor: el mismo que usa la orden de compra (línea → variante → producto). Antes: solo el del
  // producto (a.product?.supplier?.name).
  const compareBySupplier = (a, b) => {
    const sa = itemSupplier(a)?.name || "";
    const sb = itemSupplier(b)?.name || "";
    if (!sa && sb) return 1;   // sin proveedor va al final
    if (sa && !sb) return -1;
    if (sa !== sb) return sa.localeCompare(sb);
    return (a.product?.name || "").localeCompare(b.product?.name || "");
  };

  // Devuelve los ítems de la orden en el orden congelado (y lo inicializa/actualiza si hace falta).
  const getOrderedItems = (order) => {
    const items = order.items || [];
    const saved = itemOrderRef.current[order.id];
    let sorted;
    if (!saved) {
      // Primera vez que se muestra esta orden: se define el orden agrupando por proveedor
      sorted = [...items].sort(compareBySupplier);
    } else {
      // Ya hay un orden fijado: se respeta. Lo que no estaba (ítems agregados) va al final,
      // manteniendo entre sí el orden en que vino del backend (sort estable en JS moderno).
      const pos = new Map(saved.map((id, i) => [id, i]));
      sorted = [...items].sort((a, b) => {
        const pa = pos.has(a.id) ? pos.get(a.id) : Number.MAX_SAFE_INTEGER;
        const pb = pos.has(b.id) ? pos.get(b.id) : Number.MAX_SAFE_INTEGER;
        return pa - pb;
      });
    }
    const ids = sorted.map((i) => i.id);
    // Solo reescribir la ref si cambió la lista de ids (evita escrituras inútiles en cada render)
    if (!saved || saved.length !== ids.length || saved.some((id, i) => id !== ids[i])) {
      itemOrderRef.current[order.id] = ids;
    }
    return sorted;
  };

  // ── Scroll horizontal de la tabla de pedidos (flechas laterales) ─────────────
  // En pantallas chicas la tabla es más ancha que el viewport. Estas flechas la desplazan
  // sin tener que bajar hasta la barra de scroll del fondo (no se pierde la fila que se mira).
  const tableScrollRef = useRef(null);
  // canLeft/canRight: si hay desborde hacia ese lado. left/right (px): posición fija de cada flecha,
  // alineada a los bordes reales de la tabla (respeta el sidebar en pantallas grandes).
  const [tableArrows, setTableArrows] = useState({ canLeft: false, canRight: false, left: 0, right: 0 });
  const updateTableArrows = () => {
    const el = tableScrollRef.current;
    if (!el) return;
    const canLeft  = el.scrollLeft > 4;
    const canRight = el.scrollLeft < el.scrollWidth - el.clientWidth - 4;
    const rect = el.getBoundingClientRect();
    const left  = rect.left;
    const right = window.innerWidth - rect.right;
    setTableArrows((prev) =>
      (prev.canLeft === canLeft && prev.canRight === canRight && prev.left === left && prev.right === right)
        ? prev : { canLeft, canRight, left, right });
  };
  const scrollTableBy = (dir) => {
    const el = tableScrollRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(240, el.clientWidth * 0.7), behavior: "smooth" });
  };
  // Recalcular al cargar pedidos, al redimensionar y al hacer scroll de la página
  useEffect(() => {
    updateTableArrows();
    const on = () => updateTableArrows();
    window.addEventListener("resize", on);
    window.addEventListener("scroll", on, { passive: true });
    return () => { window.removeEventListener("resize", on); window.removeEventListener("scroll", on); };
  }, [orders]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Modal Nueva Venta Manual ─────────────────────────────────────────────────
  const [manualModal, setManualModal] = useState(false);
  const [allProducts, setAllProducts] = useState([]);  // cache de productos para el selector
  // Lectura del catálogo: "idle" | "loading" | "ok" | "error" (01/12/2026). Antes se leía una sola vez
  // por sesión y un error quedaba en silencio (buscador vacío, como si no hubiera productos).
  const [catalogStatus, setCatalogStatus] = useState("idle");
  const catalogSeq = useRef(0);
  // Promos de descuento por monto vigentes (desde el panel llegan las de los dos tipos de cliente)
  // Antes: const livePromos = useCartPromos(); — se leían una vez al entrar y, si fallaban, la casilla
  // "Aplicar promo" no aparecía (como si no hubiera promo). Ahora se releen al abrir la venta y un error se ve.
  const { promos: livePromos, error: promosError, loading: promosLoading, reload: reloadPromos } = useCartPromosState();
  const [manualForm, setManualForm] = useState({
    customerId: null,
    customerName: "", customerEmail: "", customerPhone: "",
    // customerType: tipo de cliente para determinar qué precio cargar al seleccionar un producto
    customerType: "MINORISTA",
    // salesChannel: canal por el que llegó el cliente (solo en ventas manuales; las web se marcan automáticamente como "WEB")
    salesChannel: "MOSTRADOR",
    paymentMethod: "EFECTIVO", status: "APPROVED", notes: "",
    // saleDate (14/12/2026): el día de la venta, "YYYY-MM-DD". Vacío = hoy (se resuelve al mostrarlo y al guardar,
    // así un modal abierto antes de la medianoche no queda con el día anterior).
    saleDate: "",
    // saleTime: la hora, "HH:MM" ("falta la hora", 14/12/2026). Vacía = la de ahora (el campo la muestra).
    saleTime: "",
    // crearCuenta: en una cotización a un cliente nuevo con email, crearle la cuenta para que pueda
    // verla y pagarla online. La contraseña la pone el vendedor y se la pasa al cliente.
    crearCuenta: true,
    cuentaPassword: "",
    // manualDiscountType/Value: descuento sobre TODA la venta ("PERCENTAGE" con % o "FIXED" con
    // un monto en pesos). Es aparte del descuento que se le puede poner a cada producto (item.desc).
    manualDiscountType: "PERCENTAGE",
    manualDiscountValue: "",
    // wantsInvoice: "Agregar IVA (factura)". Solo cuenta si el cliente es MAYORISTA, como en el checkout.
    wantsInvoice: false,
    // applyPromo: "Aplicar promo" (descuento por monto, ej. Black Friday) para los clientes que compran
    // por WhatsApp y no pasan por el checkout. Solo se ve si hay una promo vigente para ese tipo de cliente.
    applyPromo: false,
    // variantId/variantLabel: variante elegida para productos con variantes (vacío = sin variante)
    // cost: costo del ítem — se autocompleta con el costo real del producto/variante y es editable
    // desc: % de descuento de ESA línea. El precio unitario sigue siendo el de lista; el precio con
    // descuento se calcula al vuelo y es el que se guarda (el de lista queda como listPrice).
    items: [{ productId: "", productName: "", productImage: "", price: "", quantity: 1, variantId: "", variantLabel: "", cost: "", desc: "", isCustom: false }],
  });
  // manualKind: el mismo modal sirve para registrar una venta ya hecha ("SALE") o para armarle
  // una cotización al cliente ("QUOTE"). La cotización se guarda como un pedido con método
  // COTIZACION, en estado "aprobada", y el cliente la ve en "Mis cotizaciones" si tiene cuenta.
  const [manualKind, setManualKind] = useState("SALE");
  // cuentaCreadaModal: { email, password } — cartel con los datos de la cuenta recién creada, para
  // que el vendedor se los pase al cliente (no se mandan por mail).
  const [cuentaCreadaModal, setCuentaCreadaModal] = useState(null);
  const esCotizacionManual = manualKind === "QUOTE";
  const [productSearch, setProductSearch] = useState({}); // { [idx]: string }
  const [uploadingImg, setUploadingImg] = useState({}); // { [idx]: bool } — foto del producto libre subiéndose
  const [savingManual, setSavingManual] = useState(false);

  // ── Selector de modo de cliente en venta manual ──────────────────────────────
  const [customerMode, setCustomerMode] = useState("new"); // "existing" | "street" | "new"
  const [customerSearch, setCustomerSearch] = useState("");
  const [customerResults, setCustomerResults] = useState([]);
  const [searchingCustomers, setSearchingCustomers] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  // Falló la búsqueda de clientes (no es "no se encontraron")
  const [customerSearchError, setCustomerSearchError] = useState(false);
  const customerSearchSeq = useRef(0);

  const searchCustomers = async (q) => {
    setCustomerSearch(q);
    setCustomerSearchError(false);
    const seq = ++customerSearchSeq.current; // tipeando rápido, la respuesta vieja no pisa a la nueva
    if (q.length < 2) { setCustomerResults([]); setSearchingCustomers(false); return; }
    setSearchingCustomers(true);
    try {
      const res = await customersApi.getAll({ search: q, status: "APPROVED" });
      if (seq !== customerSearchSeq.current) return;
      setCustomerResults((res.data || []).slice(0, 8));
    } catch {
      // Antes: setCustomerResults([]) → "No se encontraron clientes" y el vendedor daba de alta un
      // cliente nuevo (duplicado) o vendía como MINORISTA a un mayorista. Ahora: "No se pudo buscar".
      if (seq !== customerSearchSeq.current) return;
      setCustomerResults([]);
      setCustomerSearchError(true);
    } finally {
      if (seq === customerSearchSeq.current) setSearchingCustomers(false);
    }
  };

  const selectExistingCustomer = (cust) => {
    setSelectedCustomer(cust);
    setCustomerSearch("");
    setCustomerResults([]);
    setManualForm((prev) => {
      const updatedItems = prev.items.map((item) => {
        if (!item.productId) return item;
        const prod = allProducts.find((p) => p.id === item.productId);
        if (!prod) return item;
        // Si la línea tiene variante elegida, usar su precio para el nuevo tipo de cliente
        const variant = item.variantId ? (variantOptionsCache[item.productId] || []).find?.((v) => v.id === item.variantId) : null;
        // Antes: return { ...item, price: getPriceForType(prod, cust.type) };
        return { ...item, ...linePrices(prod, variant, cust.type, item.useOffer !== false) };
      });
      return {
        ...prev,
        customerId: cust.id,
        customerName: cust.name,
        customerEmail: cust.email || "",
        customerPhone: cust.phone || "",
        customerType: cust.type,
        items: updatedItems,
      };
    });
  };

  const handleCustomerModeChange = (mode) => {
    setCustomerMode(mode);
    setSelectedCustomer(null);
    setCustomerSearch("");
    setCustomerResults([]);
    setManualForm((p) => ({
      ...p,
      customerId: null,
      customerName: "",
      customerEmail: "",
      customerPhone: "",
      customerType: "MINORISTA",
    }));
  };

  // Carga productos al abrir el modal (solo la primera vez)
  // Contraseña sugerida para la cuenta que se le crea al cliente: corta y fácil de dictar por
  // teléfono (sin caracteres que se confundan). El vendedor la puede cambiar antes de guardar.
  const sugerirPassword = () => "igwt" + Math.floor(1000 + Math.random() * 9000);

  // Lee el catálogo para el buscador (venta manual y "agregar producto" de cotizaciones). Mientras lee
  // se sigue mostrando la lista anterior; si falla queda catalogStatus "error" y se avisa con Reintentar.
  const loadAllProducts = () => {
    const seq = ++catalogSeq.current;
    setCatalogStatus("loading");
    // Antes: { limit: 500, active: true } — el tope de 500 dejaba productos afuera del buscador
    // (y "active" el backend de /products/admin/all no lo usa). all=true trae el catálogo completo,
    // igual que en cotizaciones. excludePaused: lo que el admin despublicó a mano no se ofrece.
    return productsApi.getAllAdmin({ all: true, excludePaused: true })
      .then((res) => {
        if (seq !== catalogSeq.current) return;
        setAllProducts(res.data.products || res.data || []);
        setCatalogStatus("ok");
      })
      .catch(() => {
        if (seq !== catalogSeq.current) return;
        setCatalogStatus("error");
        toast.error("No se pudo actualizar el catálogo de productos. Tocá «Reintentar» en la venta.", { id: "catalogo-venta" });
      });
  };

  const openManualModal = async (kind = "SALE") => {
    setManualKind(kind);
    setManualForm((p) => ({ ...p, cuentaPassword: sugerirPassword() }));
    setManualModal(true);
    // 01/12/2026: el catálogo se vuelve a leer CADA VEZ que se abre la venta (antes solo si la lista
    // estaba vacía: con la pantalla abierta desde la mañana, los precios se autocompletaban de un
    // producto viejo). Mientras lee, el buscador de la venta queda apagado ("Actualizando catálogo…").
    // Antes (unas horas): mientras lee, el buscador sigue con la lista anterior.
    // Antes: if (allProducts.length === 0) { try { ...getAllAdmin... } catch { /* silencioso */ } }
    loadAllProducts();
    // Variantes: se descartan las leídas antes (una variante repuesta desde entonces aparecía
    // "— sin stock" y deshabilitada). Se conservan solo las de las cotizaciones abiertas en pantalla,
    // que comparten este caché y no se vuelven a pedir hasta que se expanden de nuevo.
    const enUso = new Set();
    for (const o of orders) {
      if (!expandedOrders.has(o.id)) continue;
      for (const it of o.items || []) if (!it.variantId && it.productId) enUso.add(String(it.productId));
    }
    setVariantOptionsCache((prev) => Object.fromEntries(Object.entries(prev).filter(([pid]) => enUso.has(String(pid)))));
    // Promos vigentes: releídas al abrir (pueden haber empezado o terminado desde que se entró)
    reloadPromos();
  };

  // Viene de "+ Nueva cotización" de la pestaña Cotizaciones: abre el modal ya en modo cotización
  // y limpia el parámetro para que al recargar no se vuelva a abrir solo.
  useEffect(() => {
    if (searchParams.get("nueva") !== "cotizacion" || isCotizaciones) return;
    navigate("/admin/ordenes", { replace: true });
    openManualModal("QUOTE");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, isCotizaciones]);

  const addManualItem = () =>
    // desc: "" como la fila inicial. Antes faltaba: el cuadro de descuento quedaba sin valor propio y,
    // al borrar la línea de arriba, la que subía mostraba el % de la borrada sin aplicarlo (01/12/2026).
    setManualForm((p) => ({ ...p, items: [...p.items, { productId: "", productName: "", productImage: "", price: "", quantity: 1, variantId: "", variantLabel: "", cost: "", desc: "", isCustom: false }] }));

  const removeManualItem = (idx) =>
    setManualForm((p) => ({ ...p, items: p.items.filter((_, i) => i !== idx) }));

  const setManualItem = (idx, field, value) =>
    setManualForm((p) => {
      const items = [...p.items];
      items[idx] = { ...items[idx], [field]: value };
      return { ...p, items };
    });

  // Alterna una línea entre "producto del catálogo" y "producto libre" (algo puntual que se consigue
  // pero no está registrado). Al cambiar de modo se limpia todo lo específico del otro modo
  // (producto elegido, variante, costo, texto de búsqueda) para no arrastrar datos incoherentes.
  const toggleCustomItem = (idx) => {
    setProductSearch((p) => ({ ...p, [idx]: "" }));
    setManualForm((p) => {
      const items = [...p.items];
      const wasCustom = items[idx].isCustom;
      items[idx] = {
        ...items[idx],
        isCustom:     !wasCustom,
        productId:    "",
        productName:  "", // en modo libre lo escribe el admin; en modo catálogo lo pone el producto
        variantId:    "",
        variantLabel: "",
        cost:         "",
        offerPrice:   null,
      };
      return { ...p, items };
    });
  };

  // Precio de lista, de oferta (campaña vigente u oferta cargada a mano) y el que va a la línea, según el
  // tipo de cliente. Misma regla que el checkout (utils/productPrice.js). Antes la línea tomaba siempre el
  // de lista: un producto en campaña se vendía a mano al precio normal.
  // useOffer: la casilla "Precio de campaña" de la línea; destildada, va el de lista.
  const linePrices = (product, variant, type, useOffer = true) => {
    const { list, offer } = priceParts(product, variant, type === "MAYORISTA");
    return { listPrice: list, offerPrice: offer, price: useOffer && offer != null ? offer : list };
  };
  const patchManualItem = (idx, patch) =>
    setManualForm((p) => {
      const items = [...p.items];
      items[idx] = { ...items[idx], ...patch };
      return { ...p, items };
    });

  const selectProduct = (idx, product) => {
    setManualItem(idx, "productId", product.id);
    setManualItem(idx, "productName", product.name);
    // Precio según el tipo de cliente activo al momento de seleccionar; si está en campaña, el de campaña
    patchManualItem(idx, { ...linePrices(product, null, manualForm.customerType), useOffer: true });
    // Autocompletar el costo con el dato real del producto (editable por el admin)
    setManualItem(idx, "cost", product.cost != null ? String(product.cost) : "");
    // Al cambiar de producto se descarta la variante que hubiera elegida antes
    setManualItem(idx, "variantId", "");
    setManualItem(idx, "variantLabel", "");
    setProductSearch((p) => ({ ...p, [idx]: "" }));
    // Si el producto tiene variantes activas, cargarlas al caché (mismo mecanismo que el
    // panel de asignación de cotizaciones) para mostrar el selector de variante en la línea.
    // Antes solo si el caché estaba vacío (undefined) y un error se guardaba como [] ("no tiene"): si la
    // carga fallaba una vez, el selector no aparecía nunca más hasta recargar la página. Ahora también
    // se vuelve a pedir si falló ("error") o si el caché dice que no tiene pero el catálogo dice que sí.
    const cached = variantOptionsCache[product.id];
    const hasVariants = (product._count?.variants ?? 0) > 0;
    if (hasVariants && (cached === undefined || cached === "error" || (Array.isArray(cached) && cached.length === 0))) {
      loadProductVariants(product.id, product.name);
    }
  };

  // Selección de variante en una línea de la venta manual: guarda id + label y ajusta precio y costo
  const selectManualVariant = (idx, product, variant) => {
    if (!variant) {
      setManualItem(idx, "variantId", "");
      setManualItem(idx, "variantLabel", "");
      patchManualItem(idx, linePrices(product, null, manualForm.customerType, manualForm.items[idx]?.useOffer !== false));
      setManualItem(idx, "cost", product.cost != null ? String(product.cost) : "");
      return;
    }
    const combo = Array.isArray(variant.combination) ? variant.combination : [];
    setManualItem(idx, "variantId", variant.id);
    setManualItem(idx, "variantLabel", combo.map((c) => `${c.name}: ${c.value}`).join(" / "));
    patchManualItem(idx, linePrices(product, variant, manualForm.customerType, manualForm.items[idx]?.useOffer !== false));
    // Costo: el de la variante si tiene uno propio, sino el del producto padre
    const effCost = variant.cost != null ? variant.cost : product.cost;
    setManualItem(idx, "cost", effCost != null ? String(effCost) : "");
  };

  // Al cambiar el tipo de cliente, actualiza los precios de todos los ítems que ya tienen producto cargado
  const handleCustomerTypeChange = (newType) => {
    setManualForm((prev) => {
      const updatedItems = prev.items.map((item) => {
        if (!item.productId) return item;
        const prod = allProducts.find((p) => p.id === item.productId);
        if (!prod) return item;
        // Si la línea tiene variante elegida, usar su precio para el nuevo tipo de cliente
        const variant = item.variantId ? (variantOptionsCache[item.productId] || []).find?.((v) => v.id === item.variantId) : null;
        // Antes: return { ...item, price: getPriceForType(prod, newType) };
        return { ...item, ...linePrices(prod, variant, newType, item.useOffer !== false) };
      });
      return { ...prev, customerType: newType, items: updatedItems };
    });
  };

  // Precio final de una línea: el de lista menos su % de descuento.
  const precioConDesc = (it) => {
    const base = parseFloat(it.price) || 0;
    const d    = Math.min(100, Math.max(0, parseFloat(it.desc) || 0));
    return d > 0 ? Math.round(base * (1 - d / 100) * 100) / 100 : base;
  };

  // Subtotal a precio de LISTA (sin ningún descuento): es contra este número que se muestra
  // después cuánto se descontó en total.
  //
  // Por moneda: antes se sumaban todas las líneas juntas, así que USD 100 + $50.000 se mostraba como
  // "Total $50.100" (el servidor ya los guardaba por separado). Moneda de la línea = la del producto;
  // los productos libres van en pesos, como los guarda el servidor. Mismo criterio que "Modificar pedido".
  const manualItemCurrency = (it) =>
    (!it.isCustom && it.productId ? (allProducts || []).find((p) => p.id === it.productId)?.currency : null) || "ARS";
  const manualPorMoneda = (cur) => {
    const its = manualForm.items.filter((it) => manualItemCurrency(it) === cur);
    const lista = its.reduce((sum, it) => sum + (parseFloat(it.price) || 0) * (parseInt(it.quantity) || 0), 0);
    const desc  = its.reduce((sum, it) => sum + ((parseFloat(it.price) || 0) - precioConDesc(it)) * (parseInt(it.quantity) || 0), 0);
    return { lista, desc };
  };
  const manualHasUsd = manualForm.items.some((it) => manualItemCurrency(it) === "USD");
  const manualUsd = manualPorMoneda("USD");
  const manualSubtotalLista = manualPorMoneda("ARS").lista;
  // Lo que se bajó producto por producto
  const manualDescLineas = manualPorMoneda("ARS").desc;
  // Subtotal ya con los descuentos de cada línea: sobre este se aplica el descuento general.
  const manualSubtotal = manualSubtotalLista - manualDescLineas;

  // Promo por monto (casilla "Aplicar promo"): va primero, sobre los pesos, como en el servidor
  // (computeOrderTotals). manualPromo dice si hay una vigente para este tipo de cliente y a qué escalón
  // llega la venta; el descuento solo cuenta si la casilla está tildada.
  // Con las líneas (precio con su descuento): una promo de algunos productos mide solo esos; los ítems
  // libres no tienen producto y solo cuentan en las promos para todo. Antes: (livePromos, manualSubtotal, ...).
  const manualPromoLines = manualForm.items
    .filter((it) => it.isCustom || it.productId)
    .map((it) => ({ productId: it.isCustom ? null : it.productId, price: precioConDesc(it), quantity: parseInt(it.quantity) || 0, currency: manualItemCurrency(it) }));
  const manualPromo = cartPromoSummary(livePromos, manualPromoLines, manualForm.customerType);
  const manualPromoDesc = manualForm.applyPromo ? manualPromo.discount : 0;
  const manualTrasPromo = Math.max(0, manualSubtotal - manualPromoDesc);

  // Descuento sobre toda la venta (el de cada producto ya está dentro del subtotal).
  // Mismo criterio que el backend: el porcentaje se aplica al subtotal, el monto fijo se topea.
  // Con la promo, sobre lo que dejó la promo (manualTrasPromo; sin promo es igual a manualSubtotal).
  const manualDescGeneral = (() => {
    const v = parseFloat(manualForm.manualDiscountValue) || 0;
    if (v <= 0) return 0;
    if (manualForm.manualDiscountType === "PERCENTAGE") {
      // Antes: return Math.round(manualSubtotal * Math.min(100, v)) / 100;
      return Math.round(manualTrasPromo * Math.min(100, v)) / 100;
    }
    // Antes: return Math.min(v, manualSubtotal);
    return Math.min(v, manualTrasPromo);
  })();

  // Antes: const manualTotal = Math.max(0, manualSubtotal - manualDescGeneral);
  const manualTotal = Math.max(0, manualTrasPromo - manualDescGeneral);
  // La parte en dólares: el porcentaje general también la baja; el monto fijo está en pesos y no
  // (mismo criterio que el servidor, utils/orderTotals.js computeOrderTotals).
  const manualSubtotalUsd = manualUsd.lista - manualUsd.desc;
  const manualDescGeneralUsd = (() => {
    const v = parseFloat(manualForm.manualDiscountValue) || 0;
    if (v <= 0 || manualForm.manualDiscountType !== "PERCENTAGE") return 0;
    return Math.round(manualSubtotalUsd * Math.min(100, v)) / 100;
  })();
  const manualTotalUsd = Math.max(0, manualSubtotalUsd - manualDescGeneralUsd);

  // IVA de la venta a mano (solo MAYORISTA con "Agregar IVA"): la misma cuenta que el servidor
  // (computeOrderTotals): cada línea con la alícuota de su producto (los libres al 21%), sobre su base
  // ya bajada en proporción al descuento general, redondeando línea por línea.
  const manualConIva = manualForm.customerType === "MAYORISTA" && !!manualForm.wantsInvoice;
  const manualIva = (cur, subtotal, descGeneral) => {
    if (!manualConIva || subtotal <= 0) return 0;
    const factor = (subtotal - descGeneral) / subtotal;
    const sum = manualForm.items
      .filter((it) => manualItemCurrency(it) === cur)
      .reduce((s, it) => {
        const rate = (!it.isCustom && it.productId ? (allProducts || []).find((p) => p.id === it.productId)?.ivaRate : null) ?? 21;
        return s + Math.round(precioConDesc(it) * (parseInt(it.quantity) || 0) * factor * rate) / 100;
      }, 0);
    return Math.round(sum * 100) / 100;
  };
  // Antes: manualIva("ARS", manualSubtotal, manualDescGeneral) — la promo también baja la base del IVA
  const manualIvaArs = manualIva("ARS", manualSubtotal, manualPromoDesc + manualDescGeneral);
  const manualIvaUsd = manualIva("USD", manualSubtotalUsd, manualDescGeneralUsd);

  // Resetea por completo el formulario de venta manual (cliente + productos + búsquedas)
  const resetManualForm = () => {
    setManualKind("SALE");
    setCuentaCreadaModal(null);
    setCustomerMode("new");
    setSelectedCustomer(null);
    setCustomerSearch("");
    setCustomerResults([]);
    setProductSearch({}); // antes no se limpiaba: quedaba texto de búsqueda viejo en las líneas
    setManualForm({
      customerId: null,
      customerName: "", customerEmail: "", customerPhone: "",
      customerType: "MINORISTA",
      salesChannel: "MOSTRADOR",
      paymentMethod: "EFECTIVO", status: "APPROVED", notes: "",
      saleDate: "", saleTime: "",
      crearCuenta: true, cuentaPassword: "",
      manualDiscountType: "PERCENTAGE", manualDiscountValue: "",
      wantsInvoice: false,
      applyPromo: false,
      items: [{ productId: "", productName: "", productImage: "", price: "", quantity: 1, variantId: "", variantLabel: "", cost: "", desc: "", isCustom: false }],
    });
  };

  // Cierra el modal de venta manual. Si hay datos cargados, pide confirmación:
  // Aceptar = se borra todo y se cierra; Cancelar = se queda en el modal con los datos intactos.
  const closeManualModal = () => {
    const dirty =
      manualForm.customerId || manualForm.customerName || manualForm.customerEmail ||
      manualForm.customerPhone || manualForm.notes || manualForm.saleDate || manualForm.saleTime ||
      manualForm.items.some((it) => it.productId || it.productName || it.price || it.cost) ||
      Object.values(productSearch).some((s) => s);
    if (dirty) {
      const ok = window.confirm(
        "Si salís se va a borrar todo lo que cargaste en esta venta.\n\n" +
        "Aceptar = salir y borrar lo cargado\nCancelar = seguir con la venta"
      );
      if (!ok) return;
    }
    resetManualForm();
    setManualModal(false);
  };

  const handleSaveManual = async (e) => {
    e.preventDefault();
    // Antes: if (manualForm.items.some((it) => !it.productId)) { ... "Seleccioná un producto..." }
    // Ahora una línea es válida si tiene producto del catálogo (productId) O es un producto libre
    // con nombre escrito. Solo se rechaza la línea vacía (sin producto y sin nombre libre).
    const emptyLine = manualForm.items.some((it) =>
      it.isCustom ? !it.productName.trim() : !it.productId
    );
    if (emptyLine) {
      toast.error("Completá cada línea: elegí un producto o escribí el nombre del producto libre");
      return;
    }
    // Productos con variantes: exigir que se elija una (el stock se descuenta por variante).
    // Los productos libres no tienen variantes → se saltan.
    const missingVariant = manualForm.items.find((it) => {
      if (it.isCustom || !it.productId || it.variantId) return false;
      const variants = variantOptionsCache[it.productId];
      return Array.isArray(variants) && variants.length > 0;
    });
    if (missingVariant) {
      toast.error(`Elegí la variante de "${missingVariant.productName}"`);
      return;
    }
    // Mientras las variantes cargan (null) no se sabe si hay que elegir una. Antes la venta pasaba sin
    // variante y descontaba del producto padre; ahora además el servidor la rechaza.
    const loadingVariants = manualForm.items.find((it) => !it.isCustom && it.productId && !it.variantId && variantOptionsCache[it.productId] === null);
    if (loadingVariants) {
      toast.error(`Esperá que carguen las variantes de "${loadingVariants.productName}"`);
      return;
    }
    // Variantes que no cargaron (falló el pedido) o que nunca se pidieron aunque el catálogo diga que el
    // producto tiene: no se sabe cuál elegir. Antes pasaba y el servidor respondía "Elegí la variante"
    // sin selector en pantalla (01/12/2026). Se vuelven a pedir y aparece el selector.
    const sinCargar = manualForm.items.find((it) => {
      if (it.isCustom || !it.productId || it.variantId) return false;
      const cached = variantOptionsCache[it.productId];
      if (cached === "error") return true;
      const prod = allProducts.find((p) => p.id === it.productId);
      return (prod?._count?.variants ?? 0) > 0 && (cached === undefined || (Array.isArray(cached) && cached.length === 0));
    });
    if (sinCargar) {
      loadProductVariants(sinCargar.productId, sinCargar.productName);
      toast.error(`Cargando las variantes de "${sinCargar.productName}": elegí una en la línea y volvé a guardar`);
      return;
    }
    // Precios y costos de las líneas salen del catálogo: si no se pudo releer al abrir la venta, pueden
    // ser de una lectura vieja (01/12/2026). No se guarda hasta tenerlo al día.
    if (catalogStatus !== "ok" && manualForm.items.some((it) => !it.isCustom && it.productId)) {
      toast.error(catalogStatus === "error"
        ? "No se pudo actualizar el catálogo: tocá «Reintentar» arriba de los productos antes de guardar (los precios pueden estar viejos)"
        : "Esperá que termine de actualizarse el catálogo de productos");
      return;
    }

    // Costo por ítem: si el admin lo modificó respecto al de la base, preguntar si quiere
    // actualizar también el costo del producto/variante en la base de datos (cartel por ítem).
    const fmtCost = (n) => new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS" }).format(n);
    const itemsPayload = manualForm.items.map((it) => {
      // Producto libre: no hay producto en la base, se manda solo el nombre + precio/costo/cantidad.
      // No aplica el cartel de "actualizar costo maestro" (no hay producto que actualizar).
      if (it.isCustom) {
        const c = it.cost === "" || it.cost == null ? undefined : parseFloat(it.cost);
        const final = precioConDesc(it);
        const lista = parseFloat(it.price);
        return {
          productName:  it.productName.trim(),
          productImage: it.productImage || undefined, // foto opcional (URL de Cloudinary)
          quantity:     parseInt(it.quantity),
          // price es el precio YA con el descuento de la línea; listPrice es el de lista, para poder
          // mostrarlo tachado en la cotización y en la hoja impresa.
          price:        final,
          listPrice:    final < lista ? lista : undefined,
          cost:         c != null && !isNaN(c) ? c : undefined,
        };
      }
      const prod    = allProducts.find((p) => p.id === it.productId);
      const variant = it.variantId ? (variantOptionsCache[it.productId] || []).find?.((v) => v.id === it.variantId) : null;
      // Costo guardado en la base: el de la variante si tiene propio, sino el del producto
      const storedCost = variant ? (variant.cost != null ? variant.cost : prod?.cost ?? null) : (prod?.cost ?? null);
      const newCost    = it.cost === "" || it.cost == null ? null : parseFloat(it.cost);
      let updateProductCost = false;
      if (newCost != null && !isNaN(newCost) && newCost !== storedCost) {
        const target = variant ? `la variante "${it.variantLabel}" de "${it.productName}"` : `"${it.productName}"`;
        updateProductCost = window.confirm(
          `El costo de ${target} en la base es ${storedCost != null ? fmtCost(storedCost) : "— (sin costo)"} y pusiste ${fmtCost(newCost)}.\n\n` +
          `¿Querés actualizar el costo en la base de datos y dejarlo en ${fmtCost(newCost)}?\n\n` +
          `Aceptar = actualiza el producto en la base\nCancelar = usa este costo SOLO para esta venta`
        );
      }
      const finalCat = precioConDesc(it);
      const listaCat  = parseFloat(it.price);
      return {
        productId: it.productId,
        quantity:  parseInt(it.quantity),
        price:     finalCat,
        listPrice: finalCat < listaCat ? listaCat : undefined,
        // variantId: variante elegida (si el producto tiene variantes). El backend valida
        // pertenencia/stock y guarda el label — el descuento de stock va sobre la variante.
        variantId: it.variantId || undefined,
        // cost: costo de este ítem para ESTA venta (queda en el OrderItem, como en "Modificando pedido")
        cost:      newCost != null && !isNaN(newCost) ? newCost : undefined,
        // updateProductCost: además actualiza el costo maestro del producto/variante en la base
        updateProductCost: updateProductCost || undefined,
      };
    });

    setSavingManual(true);
    try {
      const nameToSend = customerMode === "street"
        ? (manualForm.customerName.trim() || "Cliente de mostrador")
        : manualForm.customerName;
      const { data: creada } = await ordersApi.createManual({
        customerId:    manualForm.customerId || undefined,
        customerName:  nameToSend,
        customerEmail: manualForm.customerEmail,
        customerPhone: manualForm.customerPhone || undefined,
        // En una cotización el método y el estado los fija el backend (COTIZACION + aprobada),
        // por eso el modal no muestra esos dos selectores cuando es cotización.
        paymentMethod: esCotizacionManual ? "COTIZACION" : manualForm.paymentMethod,
        status:        manualForm.status,
        crearCuenta:   esCotizacionManual && customerMode === "new" && !!manualForm.customerEmail.trim() && manualForm.crearCuenta,
        cuentaPassword: manualForm.cuentaPassword || undefined,
        manualDiscountType:  manualForm.manualDiscountValue ? manualForm.manualDiscountType : undefined,
        manualDiscountValue: manualForm.manualDiscountValue || undefined,
        // IVA: solo mayorista (el servidor vuelve a controlarlo)
        wantsInvoice:  manualForm.customerType === "MAYORISTA" && !!manualForm.wantsInvoice,
        // Promo por monto: solo si está tildada y hay una vigente para este tipo de cliente (la casilla
        // queda tildada aunque se cambie a un tipo de cliente sin promo; ahí no se manda)
        applyPromo:    !!manualForm.applyPromo && manualPromo.available,
        notes:         manualForm.notes || undefined,
        // Fecha (14/12/2026): solo en una venta y si no es hoy (la valida el servidor: nunca un día que no llegó)
        saleDate:      !esCotizacionManual && manualForm.saleDate && manualForm.saleDate !== localDay() ? manualForm.saleDate : undefined,
        // Hora: solo si la eligió (si no, la del momento en que se guarda)
        saleTime:      !esCotizacionManual && manualForm.saleTime ? manualForm.saleTime : undefined,
        salesChannel:  manualForm.salesChannel,
        customerType:  manualForm.customerType,
        // Antes se armaba acá el map de items; ahora se usa itemsPayload (armado arriba con
        // costo + confirmación de actualización de costo en la base):
        // items: manualForm.items.map((it) => ({
        //   productId: it.productId,
        //   quantity:  parseInt(it.quantity),
        //   price:     parseFloat(it.price),
        //   variantId: it.variantId || undefined,
        // })),
        items: itemsPayload,
      });
      // Avisar qué pasó con la cuenta del cliente (solo en cotizaciones)
      if (creada?.cuentaCreada) {
        toast.success("Cotización creada y cuenta lista");
        // El cartel queda abierto hasta que el vendedor lo cierre: es el único lugar donde ve la
        // contraseña (no se manda por mail).
        setCuentaCreadaModal({ email: creada.cuentaCreada, password: manualForm.cuentaPassword });
      } else if (creada?.cuentaVinculada) {
        toast.success(`Cotización creada y vinculada a la cuenta de ${creada.cuentaVinculada} (ya tenía cuenta con ese email).`, { duration: 7000 });
      } else {
        toast.success(esCotizacionManual ? "Cotización creada correctamente" : "Venta registrada correctamente");
      }
      setManualModal(false);
      // Reset movido al helper resetManualForm (se comparte con el cierre por Cancelar/✕). Antes:
      // setCustomerMode("new");
      // setSelectedCustomer(null);
      // setCustomerSearch("");
      // setCustomerResults([]);
      // setManualForm({ ... });
      resetManualForm();
      fetchOrders();
    } catch (err) {
      const msg = err.response?.data?.error || "Error al guardar la venta";
      toast.error(msg);
      // El servidor sabe que el producto tiene variantes y la pantalla no (ej. se le agregaron después de
      // abrir esta ventana): se piden las de las líneas sin variante para que aparezca el selector.
      if (msg.startsWith("Elegí la variante de")) {
        for (const it of manualForm.items) {
          if (it.isCustom || !it.productId || it.variantId) continue;
          const cached = variantOptionsCache[it.productId];
          if (!(Array.isArray(cached) && cached.length > 0)) loadProductVariants(it.productId, it.productName);
        }
      }
    } finally {
      setSavingManual(false);
    }
  };

  const toggleExpanded = (orderId) => {
    setExpandedOrders((prev) => {
      const next = new Set(prev);
      if (next.has(orderId)) {
        next.delete(orderId);
      } else {
        next.add(orderId);
        // Marcar cotización como vista al expandir → badge instantáneo
        const order = orders.find((o) => o.id === orderId);
        if (order && !order.seenByAdmin && order.paymentMethod === "COTIZACION") {
          ordersApi.markSeen(orderId).catch(() => {});
          decrementBadge("cotizaciones");
          // Actualizar estado local para quitar el badge NUEVO del card inmediatamente
          setOrders((prev) => prev.map((o) => o.id === orderId ? { ...o, seenByAdmin: true } : o));
        }
      }
      return next;
    });
  };

  const fetchOrders = () => {
    setLoading(true);
    const params = { page, limit: 20 };
    if (isCotizaciones) {
      params.paymentMethod = "COTIZACION";
    } else {
      if (filterStatus)   params.status       = filterStatus;
      if (filterSearch)   params.search       = filterSearch;
      if (filterSort)     params.sortOrder    = filterSort;
      if (filterType)     params.customerType = filterType;
    }

    setOrdersError(false);
    // Si se cambia de filtro dos veces seguidas, la respuesta vieja que llega tarde no pisa a la nueva
    const seq = ++ordersSeq.current;
    ordersApi
      .getAll(params)
      .then((res) => {
        if (seq !== ordersSeq.current) return;
        setOrders(res.data.orders);
        setPagination(res.data.pagination);
        setCheckedIds([]);
        setEditingQty({});
      })
      // Antes: .catch(console.error) — se veía "No hay órdenes con este filtro" (o, al cambiar de filtro,
      // la lista anterior como si fuera la del filtro nuevo, con las casillas tildadas). Ahora se vacía
      // (nada de lo que se ve corresponde al filtro pedido) y se avisa con Reintentar (01/12/2026).
      .catch((err) => {
        console.error(err);
        if (seq !== ordersSeq.current) return;
        setOrders([]);
        setCheckedIds([]);
        setOrdersError(true);
        toast.error(isCotizaciones ? "No se pudieron cargar las cotizaciones" : "No se pudieron cargar los pedidos", { id: "pedidos-lista" });
      })
      .finally(() => { if (seq === ordersSeq.current) setLoading(false); });
  };

  // En la pestaña de Mercado Libre no se piden los pedidos de la web (ver fetchMlSales)
  useEffect(() => {
    if (isMl) return;
    fetchOrders();
  }, [page, filterStatus, filterSearch, filterSort, filterType, isCotizaciones, isMl]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Ventas de Mercado Libre (07/12/2026; en su pestaña desde el 09/12/2026) ──
  // Antes: se pedían las del mismo tramo de fechas que la página de pedidos de la web y se intercalaban por fecha
  // (saleRange + mergeRows, con saleMatches para traducir el filtro de estado). Ahora la pestaña tiene sus propias
  // páginas y su filtro de estado (Pagadas / Canceladas); el buscador y el orden son los mismos de arriba.
  // Si fallan, se dice que no se pudieron cargar: nunca se muestran como "no hay".
  const [mlSales, setMlSales] = useState([]);
  const [mlInfo, setMlInfo] = useState(null);
  const [mlError, setMlError] = useState("");
  const [mlBusy, setMlBusy] = useState(false);
  const [mlOpen, setMlOpen] = useState(null); // número de la venta abierta
  const [mlLoading, setMlLoading] = useState(false);
  const [mlPage, setMlPage] = useState(1);
  const [mlPagination, setMlPagination] = useState(null);
  const [mlStatus, setMlStatus] = useState(""); // "" | "paid" | "cancelled" | "returned" (canceladas después de salir, 14/12/2026)
  // Desde el link del Dashboard (14/12/2026, el dueño: "esos botones me llevan a órdenes pero no me filtra por esas
  // ventas"): solo las que no suman en el Dashboard en ese período (?sinContar=1&desde=AAAA-MM-DD&hasta=AAAA-MM-DD).
  // Antes el link llevaba a /admin/ordenes sin filtro.
  const mlUncounted = isMl && searchParams.get("sinContar") === "1" ? { dateFrom: searchParams.get("desde") || "", dateTo: searchParams.get("hasta") || "" } : null;
  const mlUncountedKey = mlUncounted ? `${mlUncounted.dateFrom}|${mlUncounted.dateTo}` : "";
  const mlSeq = useRef(0);
  const fetchMlSales = () => {
    const seq = ++mlSeq.current;
    if (!isMl) { setMlSales([]); setMlLoading(false); return; }
    setMlLoading(true);
    const which = mlUncounted ? { uncounted: 1, dateFrom: mlUncounted.dateFrom || undefined, dateTo: mlUncounted.dateTo || undefined } : { status: mlStatus || undefined };
    mlApi.sales({ page: mlPage, limit: 20, ...which, sort: filterSort, search: filterSearch || undefined })
      .then((res) => {
        if (seq !== mlSeq.current) return;
        setMlSales(res.data.sales || []);
        setMlPagination(res.data.pagination || null);
        setMlInfo({ total: res.data.total, sync: res.data.sync, uncountedNet: res.data.uncountedNet ?? null });
        setMlError("");
      })
      .catch((err) => {
        if (seq !== mlSeq.current) return;
        setMlSales([]);
        setMlPagination(null);
        setMlError(err?.response?.data?.error || "no se pudieron cargar");
      })
      .finally(() => { if (seq === mlSeq.current) setMlLoading(false); });
  };
  useEffect(() => { fetchMlSales(); }, [isMl, mlPage, mlStatus, filterSearch, filterSort, mlUncountedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // Al entrar o salir del filtro del Dashboard se vuelve a la página 1
  const mlUncountedSeen = useRef(mlUncountedKey);
  useEffect(() => {
    if (mlUncountedSeen.current === mlUncountedKey) return;
    mlUncountedSeen.current = mlUncountedKey;
    setMlPage(1);
  }, [mlUncountedKey]);
  const refreshMlSales = async () => {
    setMlBusy(true);
    try {
      const r = await mlApi.refreshSales();
      if (r.data.running) toast("Mercado Libre: ya se están trayendo las ventas. En un minuto aparecen las últimas.", { id: "ml-ventas" });
      else toast.success(r.data.saved ? `Mercado Libre: ${r.data.saved} venta${r.data.saved === 1 ? "" : "s"} revisada${r.data.saved === 1 ? "" : "s"}` : "Mercado Libre: no hay ventas nuevas");
    } catch (err) {
      toast.error(err?.response?.data?.error || "No se pudieron traer las ventas de Mercado Libre", { duration: 8000 });
    } finally {
      setMlBusy(false);
      fetchMlSales();
    }
  };
  // Antes: isCotizaciones ? orders.map(...) : mergeRows(orders, mlSales, filterSort) (intercaladas por fecha)
  const orderRows = isMl ? mlSales.map((sale) => ({ sale })) : orders.map((order) => ({ order }));
  // Lo que se está viendo: los pedidos de la web o las ventas de Mercado Libre
  const listLoading = isMl ? mlLoading : loading;
  const listPagination = isMl ? mlPagination : pagination;
  const listPage = isMl ? mlPage : page;
  const setListPage = isMl ? setMlPage : setPage;

  // Etiquetas de varias ventas de ML juntas (09/12/2026, pedido del dueño: "si imprimo varias a la vez, que me
  // haga la hoja de control completa", y en .zip como Mercado Libre). Solo se eligen las que se pueden imprimir.
  const [mlLabelSel, setMlLabelSel] = useState([]); // números de venta elegidos
  const [mlLabelBusy, setMlLabelBusy] = useState(null); // "zip" | "pdf" mientras se traen
  const mlPrintable = mlSales.filter(canPrintLabel);
  // Si la lista cambia (filtro, página, una que se despachó), la selección se queda solo con las que siguen
  useEffect(() => { setMlLabelSel((sel) => { const next = keepPrintable(sel, mlSales, canPrintLabel); return next.length === sel.length ? sel : next; }); }, [mlSales]);
  const toggleMlLabel = (orderId) => setMlLabelSel((sel) => (sel.includes(orderId) ? sel.filter((id) => id !== orderId) : [...sel, orderId]));
  const getMlLabels = async (format) => {
    if (mlLabelSel.length > 50) { toast.error("Hasta 50 etiquetas por vez (es el máximo de Mercado Libre)"); return; }
    setMlLabelBusy(format);
    try {
      const r = await mlApi.saleLabels(mlLabelSel, format);
      const n = Number(r.headers?.["x-etiquetas"]) || mlLabelSel.length;
      if (format === "zip") {
        saveBlob(r.data, labelsFileName(), "application/zip");
        toast.success(`${n} etiqueta${n === 1 ? "" : "s"} de Mercado Libre descargada${n === 1 ? "" : "s"}`);
        setMlLabelSel([]);
      } else if (!openPdf(r.data)) {
        toast.error("El navegador bloqueó la ventana de las etiquetas: permití las ventanas emergentes.");
      }
    } catch (err) {
      toast.error(await blobErrorText(err, "No se pudieron traer las etiquetas"), { duration: 10000 });
    } finally {
      setMlLabelBusy(null);
    }
  };

  // En la vista de cotizaciones necesitamos proveedores (select por ítem) y el catálogo
  // (buscador de "agregar producto"). Se cargan una sola vez al entrar a esa vista.
  // Antes: los dos con .catch(() => {}): si fallaban, el select de proveedor quedaba en "Sin proveedor"
  // y el buscador de "agregar producto" sin resultados, sin aviso (01/12/2026).
  const loadSuppliers = () => {
    setSuppliersError(false);
    suppliersApi.getAll().then((res) => setSuppliers(res.data || [])).catch(() => setSuppliersError(true));
  };
  useEffect(() => {
    if (!isCotizaciones) return;
    if (suppliers.length === 0) loadSuppliers();
    if (allProducts.length === 0) loadAllProducts(); // sin los despublicados a mano
  }, [isCotizaciones]); // eslint-disable-line react-hooks/exhaustive-deps

  // Al expandir una cotización PENDING, auto-cargar variantes de cada item sin variantId asignada.
  // Esto permite saber de antemano cuáles items necesitan asignación y deshabilitar el botón Aprobar.
  // Variantes activas de un producto al caché (venta a mano y cotizaciones). Valores del caché:
  // undefined = nunca se pidió, null = cargando, [] = no tiene, [...] = las variantes, "error" = falló.
  // Antes un error se guardaba como [] ("no tiene variantes") y quedaba así hasta recargar la página:
  // en la venta a mano desaparecía el selector, la pantalla dejaba guardar sin variante y el servidor
  // respondía "Elegí la variante de…" sin que hubiera dónde elegirla (01/12/2026, un pedido de Polanco,
  // probablemente con el servidor reiniciándose por un deploy).
  const loadProductVariants = (productId, productName) => {
    setVariantOptionsCache((prev) => ({ ...prev, [productId]: null })); // null = cargando
    return productsApi.getById(productId).then((res) => {
      const variants = (res.data.variants || []).filter((v) => v.active);
      setVariantOptionsCache((prev) => ({ ...prev, [productId]: variants }));
      return variants;
    }).catch(() => {
      setVariantOptionsCache((prev) => ({ ...prev, [productId]: "error" }));
      // id: un solo aviso por producto aunque fallen varias líneas a la vez (ej. servidor reiniciándose)
      toast.error(`No se pudieron cargar las variantes de "${productName || "un producto"}". Tocá «Reintentar» en la línea.`, { id: `variantes-${productId}` });
      return null;
    });
  };

  // Cotización expandida: carga las variantes de una línea sin variante y abre su panel de asignación
  const loadQuoteItemVariants = (item) => {
    loadProductVariants(item.productId, item.product?.name).then((variants) => {
      if (variants && variants.length > 0) {
        // Auto-abrir el panel y pre-inicializar asignación
        setVariantPanelOpen((prev) => ({ ...prev, [item.id]: true }));
        setVariantAssignments((prev) => prev[item.id] ? prev : { ...prev, [item.id]: [{ variantId: "", quantity: item.quantity }] });
      }
    });
  };

  useEffect(() => {
    if (expandedOrders.size === 0) return;
    for (const order of orders) {
      if (!expandedOrders.has(order.id)) continue;
      if (order.paymentMethod !== "COTIZACION" || order.status !== "PENDING") continue;
      for (const item of (order.items || [])) {
        if (item.variantId) continue;
        // Siempre refrescar al expandir: no saltar aunque ya esté en caché (puede estar desactualizado)
        // if (variantOptionsCache[item.productId] !== undefined) continue; // comentado: caché podría ser stale
        // Marcar como cargando (null) para no lanzar requests duplicados mientras se expande
        if (variantOptionsCache[item.productId] === null) continue; // ya hay un fetch en curso
        // Antes: el fetch iba acá y un error dejaba [] en el caché (ver loadProductVariants)
        loadQuoteItemVariants(item);
      }
    }
  }, [expandedOrders, orders]); // eslint-disable-line react-hooks/exhaustive-deps

  // Determina si el botón Aprobar debe estar deshabilitado para una orden.
  // Devuelve true si algún item necesita asignación de variante y aún está incompleto.
  const isApproveBlocked = (order) => {
    if (order.paymentMethod !== "COTIZACION" || order.status !== "PENDING") return false;
    return (order.items || []).some((item) => {
      if (item.variantId) return false; // ya asignada
      const variants = variantOptionsCache[item.productId];
      if (variants === undefined || variants === null) return true; // todavía cargando
      if (variants.length === 0) return false; // sin variantes, no requiere asignación
      // Tiene variantes: verificar que la asignación esté completa
      const rows = variantAssignments[item.id] || [];
      const totalAssigned = rows.reduce((s, r) => s + (parseInt(r.quantity) || 0), 0);
      const allSelected = rows.length > 0 && rows.every((r) => r.variantId);
      return !allSelected || totalAssigned !== item.quantity;
    });
  };

  // Guardar cantidad y/o precio editado de un item (cotizaciones)
  // Precio de lista y % de descuento actuales de una línea (lo que muestran los inputs)
  const listaDeItem = (item) => (item.listPrice && item.listPrice > item.price ? item.listPrice : item.price);
  const descDeItem  = (item) => (item.listPrice && item.listPrice > item.price
    ? String(Math.round((1 - item.price / item.listPrice) * 1000) / 10)
    : "");
  const precioFinalLinea = (lista, desc) => {
    const d = Math.min(100, Math.max(0, parseFloat(desc) || 0));
    return d > 0 ? Math.round((parseFloat(lista) || 0) * (1 - d / 100) * 100) / 100 : (parseFloat(lista) || 0);
  };

  // La línea tiene algo editado que todavía no se guardó
  const tieneCambios = (itemId) =>
    editingQty[itemId] !== undefined || editingPrice[itemId] !== undefined || editingDesc[itemId] !== undefined;

  // Lo que se guardaría de una línea editada, o { error } si un valor no vale (cantidad vacía o
  // menor a 1, precio vacío o en 0): esa línea no se guarda hasta que se corrija.
  const lineaEditada = (item) => {
    // Antes: parseInt(editingQty[itemId]) a secas; ahora, si la cantidad no se tocó, la que tiene.
    const qty = editingQty[item.id] !== undefined ? parseInt(editingQty[item.id]) : item.quantity;
    if (!qty || qty < 1) return { error: "La cantidad debe ser al menos 1" };
    // El input de precio es el de LISTA; el descuento de la línea se aplica encima.
    const listaOriginal = listaDeItem(item);
    const lista = editingPrice[item.id] !== undefined ? parseFloat(editingPrice[item.id]) : listaOriginal;
    if (isNaN(lista) || lista <= 0) return { error: "El precio debe ser mayor a 0" };
    const desc = editingDesc[item.id] !== undefined ? editingDesc[item.id] : descDeItem(item);
    return { qty, lista, listaOriginal, final: precioFinalLinea(lista, desc) };
  };

  // Antes se llamaba desde el botón "OK" de la línea; ahora desde el guardado automático (más
  // abajo) y al publicar/aprobar si quedó algo sin guardar. Devuelve false si no se guardó.
  const handleSaveQty = async (orderId, itemId, item) => {
    const linea = lineaEditada(item);
    if (linea.error) { toast.error(linea.error); return false; }
    const { qty, lista, listaOriginal, final } = linea;
    const priceVal  = final;
    const listPrice = final < lista ? lista : null;
    // Solo se ofrece actualizar el precio del catálogo si cambió el de LISTA (no si solo se puso un
    // descuento: ese descuento es de esta venta, el producto no cambia de precio).
    const cambioLaLista = Math.abs(lista - listaOriginal) > 0.009;
    // Lo que se manda. Si mientras se guarda se sigue escribiendo, eso queda editado y se guarda en
    // la vuelta siguiente (por eso abajo solo se suelta lo que no cambió).
    const enviado = { qty: editingQty[itemId], price: editingPrice[itemId], desc: editingDesc[itemId] };
    const soltar = (valor) => (prev) => {
      if (prev[itemId] === undefined || prev[itemId] !== valor) return prev;
      const n = { ...prev }; delete n[itemId]; return n;
    };

    setSavingItem(itemId);
    try {
      const res = await ordersApi.updateItem(orderId, itemId, qty, priceVal, listPrice);
      setOrders((prev) => prev.map((o) => o.id === orderId ? res.data : o));
      setEditingQty(soltar(enviado.qty));
      setEditingPrice(soltar(enviado.price));
      setEditingDesc(soltar(enviado.desc));
      // Marcar la orden como "tiene cambios sin publicar"
      setDirtyOrders((prev) => new Set(prev).add(orderId));

      // Si se cambió el precio de lista, preguntar si también se actualiza el del catálogo
      if (cambioLaLista) {
        const updatedOrder = res.data;
        const updatedItem = updatedOrder.items?.find((i) => i.id === itemId);
        if (updatedItem?.productId) {
          setPriceUpdateTarget("minorista"); // reset selección cada vez que abre el modal
          setPriceUpdateConfirm({
            productId:   updatedItem.productId,
            productName: updatedItem.product?.name || "el producto",
            newPrice:    lista,
          });
        }
      }
      return true;
    } catch {
      // La línea vuelve a lo guardado: si quedara editada, el guardado automático reintentaría sin fin.
      toast.error("Error al actualizar — la línea volvió a lo guardado");
      const quitar = (prev) => { const n = { ...prev }; delete n[itemId]; return n; };
      setEditingQty(quitar);
      setEditingPrice(quitar);
      setEditingDesc(quitar);
      return false;
    } finally {
      setSavingItem(null);
    }
  };

  // Guardado automático de las líneas de cotización: ya no hay botón "OK". Al dejar de tocar la
  // cantidad, el precio o el descuento por un momento, la línea se guarda sola. De a una línea por
  // vez (savingItem): lo que se escribió mientras tanto va en la vuelta siguiente. Una línea con un
  // valor que no vale espera, con el aviso en la misma línea. Tampoco arranca mientras se guarda el
  // descuento general (savingDesc), que también recalcula los totales.
  useEffect(() => {
    if (savingItem !== null || savingDesc !== null) return;
    if (!Object.keys(editingQty).length && !Object.keys(editingPrice).length && !Object.keys(editingDesc).length) return;
    const t = setTimeout(() => {
      for (const order of orders) {
        const item = (order.items || []).find((i) => tieneCambios(i.id) && !lineaEditada(i).error);
        if (item) { handleSaveQty(order.id, item.id, item); return; }
      }
    }, 800);
    return () => clearTimeout(t);
  }, [editingQty, editingPrice, editingDesc, savingItem, savingDesc, orders]); // eslint-disable-line react-hooks/exhaustive-deps

  // Lo que se guardaría del descuento general de una cotización, o null si no hay nada nuevo: no se
  // tocó, ya se mandó, o es igual a lo guardado (ej: se cambió el tipo sin poner valor).
  // Vacío o 0 = sin descuento.
  const descGeneralPendiente = (order) => {
    const d = descGeneral[order.id];
    if (!d || d === descGeneralEnviado.current[order.id]) return null;
    const valor   = parseFloat(d.value);
    const conDesc = d.value !== "" && valor > 0;
    const nuevo = {
      manualDiscountType:  conDesc ? d.type : null,
      manualDiscountValue: conDesc ? valor : null,
    };
    const igual = (order.manualDiscountType || null) === nuevo.manualDiscountType
      && Number(order.manualDiscountValue || 0) === (nuevo.manualDiscountValue || 0);
    return igual ? null : nuevo;
  };

  // Aplica (o saca) el descuento sobre toda la cotización. Antes lo llamaba el botón "Aplicar";
  // ahora el guardado automático (más abajo) y la publicación/aprobación. Devuelve false si falló.
  const handleDescGeneral = async (orderId) => {
    const order = orders.find((o) => o.id === orderId);
    const nuevo = order && descGeneralPendiente(order);
    if (!nuevo) return true;
    descGeneralEnviado.current[orderId] = descGeneral[orderId];
    setSavingDesc(orderId);
    try {
      const res = await ordersApi.updateFields(orderId, nuevo);
      setOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, ...res.data } : o)));
      setDirtyOrders((prev) => new Set(prev).add(orderId));
      // Antes: toast.success("Descuento aplicado" / "Descuento quitado"). Guardándose solo saldría uno
      // por cada pausa al escribir; el desglose de abajo ya muestra lo aplicado.
      return true;
    } catch (err) {
      // El campo vuelve a lo guardado, así queda a la vista que no se aplicó.
      toast.error(err.response?.data?.error || "No se pudo aplicar el descuento");
      setDescGeneral((prev) => { const n = { ...prev }; delete n[orderId]; return n; });
      return false;
    } finally {
      setSavingDesc(null);
    }
  };

  // Mismo guardado automático para el descuento general (antes tenía su botón "Aplicar"). Espera a
  // que no se esté guardando ninguna línea: los dos recalculan los totales de la orden.
  useEffect(() => {
    if (savingDesc !== null || savingItem !== null) return;
    const order = orders.find((o) => descGeneralPendiente(o));
    if (!order) return;
    const t = setTimeout(() => handleDescGeneral(order.id), 800);
    return () => clearTimeout(t);
  }, [descGeneral, savingDesc, savingItem, orders]); // eslint-disable-line react-hooks/exhaustive-deps

  // Actualizar el precio global del producto en la BD
  // priceUpdateTarget determina qué campo(s) actualizar: "minorista" | "mayorista" | "ambos"
  const handleUpdateProductPrice = async () => {
    if (!priceUpdateConfirm) return;
    setUpdatingProductPrice(true);
    try {
      const fd = new FormData();
      if (priceUpdateTarget === "minorista" || priceUpdateTarget === "ambos") {
        fd.append("price", priceUpdateConfirm.newPrice);
      }
      if (priceUpdateTarget === "mayorista" || priceUpdateTarget === "ambos") {
        fd.append("wholesalePrice", priceUpdateConfirm.newPrice);
      }
      await productsApi.update(priceUpdateConfirm.productId, fd);
      toast.success(`Precio de "${priceUpdateConfirm.productName}" actualizado`);
    } catch {
      toast.error("Error al actualizar el precio del producto");
    } finally {
      setUpdatingProductPrice(false);
      setPriceUpdateConfirm(null);
    }
  };

  // Eliminar un item de una cotización
  const handleDeleteItem = async (orderId, itemId, itemName) => {
    if (!confirm(`¿Eliminar "${itemName}" de la cotización?`)) return;
    setSavingItem(itemId);
    try {
      const res = await ordersApi.deleteItem(orderId, itemId);
      setOrders((prev) => prev.map((o) => o.id === orderId ? res.data : o));
      setDirtyOrders((prev) => new Set(prev).add(orderId));
    } catch {
      toast.error("Error al eliminar");
    } finally {
      setSavingItem(null);
    }
  };

  // ── Proveedor por ítem (vista de cotizaciones) ───────────────────────────────
  // De dónde sale el proveedor que usa la orden de compra para esta línea: el elegido para este pedido
  // en "Modificar pedido" ("linea"), el propio de la variante ("variante") o el del producto.
  const supplierSource = (item) => (item.supplierId != null ? "linea" : item.variant?.supplier ? "variante" : "producto");

  // Cambia el proveedor en el mismo lugar de donde sale (01/12/2026). Antes cambiaba siempre el del
  // PRODUCTO: si la línea o la variante tenían uno propio, la orden de compra seguía con ese y el
  // cambio parecía no hacer nada. Antes: (orderId, productId, supplierId) → productsApi.quickUpdate.
  const handleChangeItemSupplier = async (orderId, item, supplierId) => {
    const productId = item.productId;
    const source = supplierSource(item);
    const value = supplierId === "" ? null : supplierId;
    setSavingSupplier(item.id);
    try {
      const sup = suppliers.find((s) => String(s.id) === String(supplierId)) || null;
      const supObj = sup ? { id: sup.id, name: sup.name, street: sup.street, phone: sup.phone } : null;
      if (source === "linea") {
        // Solo esta línea de este pedido ("" = vuelve al de la variante o al del producto)
        await ordersApi.updateItemSupplier(orderId, item.id, value);
        setOrders((prev) => prev.map((o) => (o.id !== orderId ? o : {
          ...o,
          items: (o.items || []).map((it) => (it.id === item.id ? { ...it, supplierId: sup?.id ?? null, supplier: supObj } : it)),
        })));
        toast.success(sup ? `Proveedor de este pedido: ${sup.name}` : "Vuelve al proveedor de siempre");
        return;
      }
      if (source === "variante") {
        // La variante, en todos los pedidos ("" = vuelve al del producto)
        await variantsApi.updateVariant(item.variantId, { supplierId: value });
        setOrders((prev) => prev.map((o) => ({
          ...o,
          items: (o.items || []).map((it) => (it.variantId === item.variantId && it.variant
            ? { ...it, variant: { ...it.variant, supplier: supObj } }
            : it)),
        })));
        toast.success(sup ? `Proveedor de la variante: ${sup.name}` : "La variante usa el proveedor del producto");
        return;
      }
      await productsApi.quickUpdate(productId, { supplierId: value });
      // Actualizar en memoria todos los ítems (de cualquier orden) que usen ese producto
      setOrders((prev) => prev.map((o) => ({
        ...o,
        items: (o.items || []).map((it) => it.productId === productId
          ? { ...it, product: { ...it.product, supplierId: sup?.id ?? null, supplier: supObj } }
          : it),
      })));
      toast.success(sup ? `Proveedor: ${sup.name}` : "Proveedor quitado");
    } catch (err) {
      // El proveedor de una variante se cambia con el permiso de Productos: sin él, el servidor responde
      // 403 y conviene decir por qué. Antes: siempre "No se pudo cambiar el proveedor".
      const permiso = err.response?.status === 403 && source === "variante";
      toast.error(permiso
        ? "Para cambiar el proveedor de una variante hace falta el permiso de Productos"
        : err.response?.data?.error || "No se pudo cambiar el proveedor");
    } finally {
      setSavingSupplier(null);
    }
  };

  // ── Agregar un producto a una cotización ya creada ───────────────────────────
  const handleAddProductToOrder = async (orderId) => {
    const sel = addProductSel[orderId];
    if (!sel?.product) { toast.error("Elegí un producto"); return; }
    const qty = parseInt(sel.quantity) || 1;
    setAddingProduct(orderId);
    try {
      await ordersApi.addItem(orderId, { productId: sel.product.id, quantity: qty });
      // Refrescamos del server: el backend recalcula total y snapshot
      await fetchOrders();
      setDirtyOrders((prev) => new Set(prev).add(orderId));
      setAddProductSel((prev) => ({ ...prev, [orderId]: { product: null, search: "", quantity: 1 } }));
      toast.success("Producto agregado a la cotización");
    } catch (err) {
      toast.error(err.response?.data?.error || "No se pudo agregar el producto");
    } finally {
      setAddingProduct(null);
    }
  };

  // Abrir el panel de asignación de variantes para un item de cotización.
  // Siempre hace fetch fresco para mostrar stock actualizado (evita caché desactualizado).
  const openVariantPanel = async (item) => {
    setVariantPanelOpen((prev) => ({ ...prev, [item.id]: true }));
    // Marcar como cargando (null) para mostrar spinner mientras refresca
    setVariantOptionsCache((prev) => ({ ...prev, [item.productId]: null }));
    try {
      const res = await productsApi.getById(item.productId);
      const variants = (res.data.variants || []).filter((v) => v.active);
      setVariantOptionsCache((prev) => ({ ...prev, [item.productId]: variants }));
      // Inicializar asignaciones: una fila vacía (solo si no hay asignación previa)
      if (!variantAssignments[item.id]) {
        setVariantAssignments((prev) => ({ ...prev, [item.id]: [{ variantId: "", quantity: item.quantity }] }));
      }
    } catch {
      toast.error("No se pudieron cargar las variantes");
      setVariantPanelOpen((prev) => ({ ...prev, [item.id]: false }));
      // Antes el caché quedaba en null ("cargando") para siempre: Aprobar seguía bloqueado y al
      // expandir no se volvía a pedir. "error" = el botón «Asignar variante» vuelve a intentar.
      setVariantOptionsCache((prev) => ({ ...prev, [item.productId]: "error" }));
    }
  };

  const updateAssignment = (itemId, idx, field, value) => {
    setVariantAssignments((prev) => {
      const rows = [...(prev[itemId] || [])];
      rows[idx] = { ...rows[idx], [field]: value };
      return { ...prev, [itemId]: rows };
    });
  };

  const addAssignmentRow = (itemId, item) => {
    setVariantAssignments((prev) => {
      const rows = [...(prev[itemId] || [])];
      const totalAssigned = rows.reduce((s, r) => s + (parseInt(r.quantity) || 0), 0);
      if (totalAssigned >= item.quantity) return prev; // no agregar si ya se cubrió la cantidad
      const remaining = item.quantity - totalAssigned;
      rows.push({ variantId: "", quantity: Math.max(1, remaining) });
      return { ...prev, [itemId]: rows };
    });
  };

  const removeAssignmentRow = (itemId, idx) => {
    setVariantAssignments((prev) => {
      const rows = (prev[itemId] || []).filter((_, i) => i !== idx);
      return { ...prev, [itemId]: rows };
    });
  };

  // Abrir modal de nota y luego publicar o aprobar
  const openNoteModal = (orderId, action) => {
    if (action === "approve") {
      // Verificar que todos los panels abiertos de asignación estén completos
      const order = orders.find((o) => o.id === orderId);
      for (const item of (order?.items || [])) {
        if (!variantPanelOpen[item.id]) continue; // panel no abierto → no verificar
        const rows = variantAssignments[item.id] || [];
        const totalAssigned = rows.reduce((s, r) => s + (parseInt(r.quantity) || 0), 0);
        const allSelected = rows.length > 0 && rows.every((r) => r.variantId);
        if (!allSelected || totalAssigned !== item.quantity) {
          toast.error(`Completá la asignación de variantes para "${item.product?.name || "producto"}" antes de aprobar (${totalAssigned}/${item.quantity} unid. asignadas)`);
          return;
        }
        if (totalAssigned > item.quantity) {
          toast.error(`La asignación de "${item.product?.name || "producto"}" supera la cantidad pedida (${totalAssigned} > ${item.quantity}). Eliminá filas sobrantes.`);
          return;
        }
      }
    }
    setNoteModal({ orderId, action });
    setNoteText("");
  };

  // notify: true = aprobar/publicar y notificar al cliente; false = solo aprobar (sin notificación)
  const handleConfirmAction = async (notify = true) => {
    if (!noteModal) return;
    const { orderId, action } = noteModal;
    setPublishing(orderId);
    try {
      // Si quedó una línea o el descuento general sin guardar (el guardado automático espera un
      // momento), se guarda antes, para no publicar ni aprobar con el precio o el descuento viejo.
      const pendientes = (orders.find((o) => o.id === orderId)?.items || []).filter((i) => tieneCambios(i.id));
      for (const item of pendientes) {
        if (!(await handleSaveQty(orderId, item.id, item))) return;
      }
      if (!(await handleDescGeneral(orderId))) return;
      if (action === "publish") {
        // Antes: await ordersApi.publishCotizacion(orderId, noteText); — siempre notificaba.
        // Ahora respeta el botón elegido ("Publicar y notificar" vs "Publicar sin notificar").
        await ordersApi.publishCotizacion(orderId, noteText, notify);
        toast.success(notify
          ? "Cambios publicados — el cliente fue notificado"
          : "Cambios publicados (sin notificar al cliente)");
        setDirtyOrders((prev) => { const n = new Set(prev); n.delete(orderId); return n; });
      } else {
        // Recopilar asignaciones de variantes para esta orden
        const order = orders.find((o) => o.id === orderId);
        const itemAssignments = [];
        for (const item of (order?.items || [])) {
          const rows = variantAssignments[item.id] || [];
          for (const row of rows) {
            if (row.variantId && parseInt(row.quantity) > 0) {
              itemAssignments.push({ itemId: item.id, variantId: parseInt(row.variantId), quantity: parseInt(row.quantity) });
            }
          }
        }
        await ordersApi.approveCotizacion(orderId, noteText, itemAssignments, notify);
        toast.success(notify ? "Cotización aprobada — el cliente fue notificado" : "Cotización aprobada (sin notificar al cliente)");
      }
      fetchOrders();
    } catch (err) {
      toast.error(err?.response?.data?.error || "Error al procesar la acción");
    } finally {
      setPublishing(null);
      setNoteModal(null);
      setNoteText("");
    }
  };

  // Checkbox individual
  const toggleCheck = (id) => {
    setCheckedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  // Checkbox "seleccionar todos" de la página actual
  const allChecked = orders.length > 0 && orders.every((o) => checkedIds.includes(o.id));
  const someChecked = checkedIds.length > 0 && !allChecked;

  const toggleAll = () => {
    if (allChecked) {
      setCheckedIds([]);
    } else {
      setCheckedIds(orders.map((o) => o.id));
    }
  };

  // handleStatusChange / handleUpdateFields vivían acá para el modal de detalle, que se eliminó
  // (el botón "Ver detalle" ahora navega directo a /admin/ordenes/:id). Esos controles ya existen
  // en AdminOrderDetail.jsx, que es donde se gestiona el estado de la orden a partir de ahora.

  // Estilos compartidos de la impresión de órdenes (individual y masiva).
  const ORDER_PRINT_STYLES = `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; font-size: 12px; color: #1e293b; background: #f1f5f9; }
    .page { max-width: 720px; margin: 0 auto 16px; background: #fff; padding: 28px; }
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
    @media print {
      body { background: #fff; }
      .page { padding: 16px; max-width: 100%; margin: 0; }
      .page:not(:last-child) { page-break-after: always; }
      .print-btn { display: none !important; }
    }
  `;

  // Abre una ventana de impresión con uno o más bloques <div class="page">.
  // soloCotizaciones: la casilla "Módulo / estante" usa la preferencia de las cotizaciones (de
  // entrada sin tildar) en lugar de la de las órdenes (ver printLocation.js).
  const openOrdersPrint = (title, pagesHtml, soloCotizaciones = false) => {
    const html = `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8" /><title>${title}</title><style>${ORDER_PRINT_STYLES}${photoSizeCss(40)}${locationCss()}</style></head>
<body>
<div class="print-btn" style="position:fixed;top:12px;right:12px;z-index:9999;display:flex;align-items:center;gap:8px">
  ${soloCotizaciones
    ? locationControlsHtml(LOCATION_KEYS.cotizaciones, false)
    : locationControlsHtml(LOCATION_KEYS.orders, true)}
  ${photoSizeControlsHtml(PHOTO_SIZE_KEYS.orders, 40)}
  <button onclick="window.print()" style="background:#1e40af;color:#fff;border:none;border-radius:8px;padding:10px 20px;font-size:14px;font-weight:700;cursor:pointer">🖨️ Imprimir</button>
</div>
${pagesHtml}
</body></html>`;
    const blob = new Blob([html], { type: "text/html" });
    const url  = URL.createObjectURL(blob);
    const win  = window.open(url, "_blank", "width=820,height=760");
    if (win) win.onload = () => { win.focus(); URL.revokeObjectURL(url); };
  };

  // Construye el bloque <div class="page">…</div> de UNA orden. Reutilizado por la impresión
  // individual (handlePrint) y la masiva (handleBulkPrint) — así en la masiva cada orden queda en
  // su propia hoja, SIN mezclarse (page-break entre ellas, ver ORDER_PRINT_STYLES).
  // withPrices = false: sin precio por unidad, sin total por línea y sin totales; la cantidad pasa
  // a la columna de la derecha (se elige en PrintPricesModal).
  const buildOrderPageHTML = (order, withPrices = true) => {
    // Una cotización se le manda al cliente (impresa o en PDF), así que se imprime distinto: con la
    // nota mostrada como "Nota del vendedor" en lugar de interna. La ubicación en el depósito ya no
    // se saca acá: se elige en la hoja con la casilla "Módulo / estante" (de entrada sin tildar en
    // las cotizaciones).
    const esCotizacion = order.paymentMethod === "COTIZACION";
    const status  = STATUS_CONFIG[order.status]  || { label: order.status };
    const payment = PAYMENT_LABEL[order.paymentMethod] || { label: order.paymentMethod, icon: "" };
    const type    = TYPE_LABEL[order.customerType]     || { label: order.customerType, color: "" };
    const channel = CHANNEL_LABEL[order.salesChannel]  || { label: order.salesChannel, icon: "" };

    // Antes: el subtotal sumaba pesos y dolares juntos y el cupon/IVA salian de los campos crudos
    // de la orden, que en un pedido mixto mezclaban las dos monedas.
    const Tp = getOrderTotals(order);
    const subtotalSinDesc = Tp.ars.subtotal;
    const hasDiscount = Tp.ars.discount > 0 || Tp.usd.discount > 0;
    const hasIva      = order.wantsInvoice && (Tp.ars.iva > 0 || Tp.usd.iva > 0);

    // Filas de producto compactas con imagen pequeña
    // En el orden elegido en "Ordenar por" del detalle del pedido (se recuerda en el navegador).
    // Antes: (order.items || []) como se cargaron.
    const itemCards = sortOrderItems(order.items, loadOrderItemSort()).map((item) => {
      const imgSrc = item.product?.images?.[0] ? getImageUrl(item.product.images[0]) : null;
      // class="ph": el tamaño se elige en la hoja (Chico / Mediano / Grande, ver printPhotoSize.js).
      // Antes: width:40px;height:40px fijos.
      const imgHtml = imgSrc
        ? `<img src="${esc(imgSrc)}" alt="" class="ph" style="object-fit:cover;border-radius:6px;border:1px solid #e2e8f0;flex-shrink:0" />`
        : `<div class="ph" style="background:#f1f5f9;border-radius:6px;border:1px solid #e2e8f0;display:flex;align-items:center;justify-content:center;font-size:16px;flex-shrink:0">📦</div>`;
      // Ubicación en depósito (módulo/estante): se resalta para que quien separa el pedido sepa dónde buscar.
      // Si la variante tiene su propia ubicación, predomina; si no, cae a la del producto (fallback por campo).
      // class="loc": se muestra u oculta con la casilla "Módulo / estante" de la hoja (ver printLocation.js).
      // Antes: const mod = esCotizacion ? null : (...); — en las cotizaciones no salía nunca.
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
              ${withPrices ? `<div style="font-size:11px;color:#94a3b8">${item.listPrice > item.price
                ? `<span style="text-decoration:line-through;opacity:.6">${formatPriceWithCurrency(item.listPrice, item.currency)}</span> <span style="color:#16a34a;font-weight:700">${formatPriceWithCurrency(item.price, item.currency)}</span>`
                : formatPriceWithCurrency(item.price, item.currency)} c/u × ${item.quantity} unid.${item.listPrice > item.price
                ? ` <span style="color:#16a34a;font-weight:700">(-${String(Math.round((1 - item.price / item.listPrice) * 1000) / 10).replace(".", ",")}%)</span>` : ""}</div>` : ""}
            </div>
          </div>
        </td>
        <td style="padding:7px 8px;border-bottom:1px solid #f1f5f9;text-align:right;font-size:13px;font-weight:700;color:#1e293b;white-space:nowrap;vertical-align:middle">${withPrices ? formatPriceWithCurrency(item.price * item.quantity, item.currency) : `${item.quantity} unid.`}</td>
      </tr>`;
    }).join("");

    // Resumen de totales, separado por moneda igual que la impresión del detalle
    // (AdminOrderDetail.jsx). Antes salía todo con formato de pesos y sin renglón "TOTAL USD": una
    // notebook de USD 575 se imprimía como "$ 575,00" y no aparecía en ningún total.
    const hasUsdPrint   = Tp.hasUsd;
    const showArsPrint  = !hasUsdPrint || Tp.ars.total > 0 || Tp.ars.subtotal > 0;
    const totLabelStyle = 'style="padding:8px 8px 0;font-size:15px;font-weight:900;color:#1e293b"';
    const totValueStyle = 'style="padding:8px 8px 0;text-align:right;font-size:15px;font-weight:900;color:#1e293b"';

    const totalRows = `
      <tr><td style="padding:4px 8px;font-size:12px;color:#64748b">Subtotal (${(order.items || []).reduce((s, i) => s + i.quantity, 0)} items)</td><td style="padding:4px 8px;text-align:right;font-size:12px;color:#64748b">${showArsPrint ? formatPrice(subtotalSinDesc) : ""}${hasUsdPrint && Tp.usd.subtotal > 0 ? `${showArsPrint ? "<br>" : ""}${formatPriceWithCurrency(Tp.usd.subtotal, "USD")}` : ""}</td></tr>
      ${Tp.ars.line > 0 || Tp.usd.line > 0 ? `<tr><td style="padding:4px 8px;font-size:12px;color:#16a34a">🏷 Descuento en productos</td><td style="padding:4px 8px;text-align:right;font-size:12px;color:#16a34a">− ${formatPrice(Tp.ars.line)}${Tp.usd.line > 0 ? `<br>− ${formatPriceWithCurrency(Tp.usd.line, "USD")}` : ""}</td></tr>` : ""}
      ${Tp.ars.promo > 0 ? `<tr><td style="padding:4px 8px;font-size:12px;color:#16a34a">🎉 ${esc(promoLabel(order))}</td><td style="padding:4px 8px;text-align:right;font-size:12px;color:#16a34a">− ${formatPrice(Tp.ars.promo)}</td></tr>` : ""}
      ${Tp.ars.coupon > 0 || Tp.usd.coupon > 0 ? `<tr><td style="padding:4px 8px;font-size:12px;color:#16a34a">🏷 Cupón${order.coupon?.code ? ` <strong>${esc(order.coupon.code)}</strong>` : ""}${order.coupon?.discountType === "PERCENTAGE" ? ` (${order.coupon.discountValue}% off)` : ""}</td><td style="padding:4px 8px;text-align:right;font-size:12px;color:#16a34a">− ${formatPrice(Tp.ars.coupon)}${Tp.usd.coupon > 0 ? `<br>− ${formatPriceWithCurrency(Tp.usd.coupon, "USD")}` : ""}</td></tr>` : ""}
      ${Tp.ars.manual > 0 || Tp.usd.manual > 0 ? `<tr><td style="padding:4px 8px;font-size:12px;color:#16a34a">🏷 Descuento general${order.manualDiscountType === "PERCENTAGE" && order.manualDiscountValue ? ` (${order.manualDiscountValue}% off)` : ""}</td><td style="padding:4px 8px;text-align:right;font-size:12px;color:#16a34a">− ${formatPrice(Tp.ars.manual)}${Tp.usd.manual > 0 ? `<br>− ${formatPriceWithCurrency(Tp.usd.manual, "USD")}` : ""}</td></tr>` : ""}
      ${hasIva ? `<tr><td style="padding:4px 8px;font-size:12px;color:#64748b">IVA</td><td style="padding:4px 8px;text-align:right;font-size:12px;color:#64748b">+ ${formatPrice(Tp.ars.iva)}${Tp.usd.iva > 0 ? `<br>+ ${formatPriceWithCurrency(Tp.usd.iva, "USD")}` : ""}</td></tr>` : ""}
      ${showArsPrint ? `<tr style="border-top:2px solid #1e293b"><td ${totLabelStyle}>TOTAL${hasUsdPrint ? " ARS" : ""}</td><td ${totValueStyle}>${formatPrice(Tp.ars.total)}</td></tr>` : ""}
      ${hasUsdPrint ? `<tr ${showArsPrint ? "" : 'style="border-top:2px solid #1e293b"'}><td ${totLabelStyle}>TOTAL USD</td><td ${totValueStyle}>${formatPriceWithCurrency(Tp.usd.total, "USD")}</td></tr>` : ""}`;

    // Sin precios, el cierre de la hoja es solo el total de unidades.
    const unitsRow = `<tr style="border-top:2px solid #1e293b"><td ${totLabelStyle}>UNIDADES</td><td ${totValueStyle}>${(order.items || []).reduce((s, i) => s + i.quantity, 0)}</td></tr>`;

    return `<div class="page">

  <div class="header">
    <div>
      <div class="logo-name">⚡ IGWT Store</div>
    </div>
    <div>
      <div class="order-badge">${esCotizacion ? "Cotización" : "Orden"} #${order.id}</div>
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
      <div class="card-title">${esCotizacion ? "Cotización" : "Pedido"}</div>
      <div class="row"><span class="row-label">Estado</span><span class="row-value">${esc(status.label)}</span></div>
      ${esCotizacion ? "" : `<div class="row"><span class="row-label">Pago</span><span class="row-value">${payment.icon} ${esc(payment.label)}</span></div>
      <div class="row"><span class="row-label">Canal</span><span class="row-value">${channel.icon} ${esc(channel.label)}</span></div>`}
      ${order.wantsInvoice ? `<div class="row"><span class="row-label">Factura</span><span class="row-value" style="color:#2563eb">Solicitada — IVA 21%</span></div>` : ""}
    </div>
  </div>

  ${order.customerNote ? `<div class="note-box" style="background:#fffbeb;border:1px solid #fde68a;color:#92400e">💬 <strong>Nota del cliente:</strong> ${esc(order.customerNote)}</div>` : ""}
  ${order.adminNotes   ? `<div class="note-box" style="background:#eff6ff;border:1px solid #bfdbfe;color:#1e40af">📋 <strong>${esCotizacion ? "Nota del vendedor" : "Nota interna"}:</strong> ${esc(order.adminNotes)}</div>` : ""}

  <div class="section-title">Productos</div>
  <table>
    <tbody>${itemCards}</tbody>
  </table>

  <table class="totals-table">
    <tbody>${withPrices ? totalRows : unitsRow}</tbody>
  </table>

  <div class="footer">Generado el ${new Date().toLocaleString("es-AR")} · IGWT Store</div>
</div>`;
  };

  // Abre la hoja de una o más órdenes con los precios o sin ellos.
  const printOrders = (list, withPrices) => {
    const pages = list.map((o) => buildOrderPageHTML(o, withPrices)).join("\n");
    const soloCotizaciones = list.every((o) => o.paymentMethod === "COTIZACION");
    if (list.length === 1) {
      const titulo = list[0].paymentMethod === "COTIZACION" ? "Cotización" : "Orden";
      openOrdersPrint(`${titulo} #${list[0].id} — IGWT Store`, pages, soloCotizaciones);
    } else {
      openOrdersPrint(`${list.length} órdenes — IGWT Store`, pages, soloCotizaciones);
    }
  };

  // Impresión de UNA orden. Antes imprimía directo; ahora pregunta si la hoja lleva los precios.
  // También en las cotizaciones: sin precios sirven para armar el pedido o entregarlo sin mostrar
  // montos. Antes: if (order.paymentMethod === "COTIZACION") return printOrders([order], true);
  const handlePrint = (order) => {
    const tipo = order.paymentMethod === "COTIZACION" ? "cotización" : "orden";
    setPrintAsk({ list: [order], title: `Imprimir ${tipo} #${order.id}` });
  };

  // Impresión MASIVA: todas las órdenes seleccionadas, cada una en su hoja (sin mezclarse).
  // La elección del modal vale para todas las hojas, cotizaciones incluidas (antes, si eran todas
  // cotizaciones, imprimía directo con precios).
  const handleBulkPrint = () => {
    const selected = orders.filter((o) => checkedIds.includes(o.id));
    if (selected.length === 0) return;
    setPrintAsk({
      list: selected,
      title: selected.length === 1 ? `Imprimir orden #${selected[0].id}` : `Imprimir ${selected.length} órdenes`,
    });
  };

  // OC combinada: abre la orden de compra CONSOLIDADA de todas las órdenes seleccionadas
  // (productos agrupados por proveedor, sumando cantidades entre las ventas).
  const handleBulkOC = () => {
    if (checkedIds.length === 0) return;
    navigate(`/admin/ordenes/oc-multiple?ids=${checkedIds.join(",")}`);
  };

  const handleDelete = async (order) => {
    // 30/11/2026: eliminar devuelve el stock que el pedido había descontado (antes se perdía). Antes el
    // mensaje era solo "¿Eliminar la orden #N de X? Esta acción no se puede deshacer."
    if (!confirm(`¿Eliminar la orden #${order.id} de ${order.customerName}? Si ya había descontado stock, las unidades vuelven. Esta acción no se puede deshacer.`)) return;
    try {
      const res = await ordersApi.delete(order.id);
      const back = res.data?.stockReturned || 0;
      toast.success(back > 0 ? `Orden #${order.id} eliminada: volvieron ${back} unidad${back === 1 ? "" : "es"} al stock` : `Orden #${order.id} eliminada`);
      fetchOrders();
    } catch (err) {
      toast.error("Error al eliminar la orden");
    }
  };

  // Borrado masivo: elimina todas las órdenes seleccionadas en paralelo
  const handleBulkDelete = async () => {
    if (!confirm(`¿Eliminar las ${checkedIds.length} órdenes seleccionadas? Las que ya habían descontado stock lo devuelven. Esta acción no se puede deshacer.`)) return;
    setBulkDeleting(true);
    try {
      await Promise.all(checkedIds.map((id) => ordersApi.delete(id)));
      toast.success(`${checkedIds.length} órdenes eliminadas`);
      fetchOrders();
    } catch (err) {
      toast.error("Error al eliminar algunas órdenes");
      fetchOrders();
    } finally {
      setBulkDeleting(false);
    }
  };

  const formatPrice = (price) =>
    new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS" }).format(price);

  const formatDate = (dateStr) =>
    new Date(dateStr).toLocaleString("es-AR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

  // ── Vista de cotizaciones ────────────────────────────────────────────────────
  if (isCotizaciones) {
    return (
      <AdminLayout title="Cotizaciones">
        <div className="space-y-4">
          {/* El modal de alta vive en la vista de Órdenes (este return es aparte), así que el botón
              lleva allá con ?nueva=cotizacion y el efecto de abajo abre el modal ya en Cotización. */}
          <button
            onClick={() => navigate("/admin/ordenes?nueva=cotizacion")}
            className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-semibold hover:bg-emerald-700 transition-colors"
          >
            + Nueva cotización
          </button>

          {loading && (
            <div className="flex justify-center py-12">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" />
            </div>
          )}

          {/* 01/12/2026: un error ya no cae en "No hay cotizaciones pendientes" */}
          {!loading && ordersError && (
            <LoadErrorRetry message="No se pudieron cargar las cotizaciones" onRetry={fetchOrders} />
          )}

          {!loading && !ordersError && orders.length === 0 && (
            <div className="text-center py-16 text-slate-400">
              <p className="text-4xl mb-3">📋</p>
              <p className="text-lg">No hay cotizaciones pendientes</p>
            </div>
          )}

          {orders.map((order) => {
            const isExpanded = expandedOrders.has(order.id);
            return (
              <div key={order.id} className={`card overflow-hidden ${!order.seenByAdmin ? "border-l-4 border-l-blue-500" : ""}`}>
                {/* ── Cabecera compacta (siempre visible) ── */}
                <div className="flex items-center gap-3 px-5 py-4">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-bold text-slate-800">Cotización #{order.id}</span>
                      <span className={`text-xs px-2 py-0.5 rounded-full font-semibold ${STATUS_CONFIG[order.status]?.color}`}>
                        {STATUS_CONFIG[order.status]?.icon} {STATUS_CONFIG[order.status]?.label}
                      </span>
                      {!order.seenByAdmin && (
                        <span className="text-[10px] font-bold bg-blue-500 text-white px-1.5 py-0.5 rounded-full leading-none">NUEVO</span>
                      )}
                      {dirtyOrders.has(order.id) && (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-orange-100 text-orange-700 font-semibold">
                          ● Cambios sin publicar
                        </span>
                      )}
                      {/* El cliente cambió cantidades, sacó o agregó productos desde su cuenta: la
                          cotización volvió a Pendiente y hay que revisarla y aprobarla de nuevo. */}
                      {order.customerModifiedAt && (
                        <span
                          className="text-xs px-2 py-0.5 rounded-full bg-violet-100 text-violet-700 font-semibold"
                          title={`El cliente la modificó el ${new Date(order.customerModifiedAt).toLocaleString("es-AR")}`}
                        >
                          ✏️ La modificó el cliente
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-slate-500 mt-0.5 truncate">
                      {order.customerName} · {order.customerEmail}
                    </p>
                  </div>

                  <div className="text-right flex-shrink-0">
                    <p className="text-xs text-slate-400">Total estimado</p>
                    {/* Antes: formatPrice(order.total) — en un pedido mixto ese numero mezclaba
                        pesos y dolares y se mostraba con el "$" de pesos. */}
                    {(() => { const t = getOrderTotals(order); return (
                      <>
                        {(!t.hasUsd || t.ars.total > 0) && <p className="font-bold text-slate-900">{formatPrice(t.ars.total)}</p>}
                        {t.hasUsd && <p className="font-bold text-slate-900">{formatPriceWithCurrency(t.usd.total, "USD")}</p>}
                      </>
                    ); })()}
                  </div>

                  <button
                    onClick={() => toggleExpanded(order.id)}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition-colors flex-shrink-0"
                  >
                    {isExpanded ? "Ocultar" : "Ver detalles"}
                    <svg
                      className={`w-3.5 h-3.5 transition-transform ${isExpanded ? "rotate-180" : ""}`}
                      fill="none" stroke="currentColor" viewBox="0 0 24 24"
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                    </svg>
                  </button>
                </div>

                {/* ── Detalle expandible ── */}
                {isExpanded && (
                  <div className="border-t border-slate-100 px-5 pb-5 pt-4 space-y-4">
                    {/* Info cliente */}
                    <div className="text-xs text-slate-400 flex gap-4 flex-wrap">
                      {order.customerPhone && <span>📞 {order.customerPhone}</span>}
                      <span>🕐 {formatDate(order.createdAt)}</span>
                    </div>

                    {/* Items editables — el orden se fija la primera vez (agrupado por PROVEEDOR) y
                        después NO se mueve más, aunque se edite cantidad, precio o proveedor.
                        Antes acá se re-ordenaba en cada render con este sort inline:
                        [...(order.items || [])].sort((a, b) => { ...comparación por proveedor... })
                        y por eso el producto editado saltaba de posición. Ver getOrderedItems(). */}
                    <div className="space-y-2">
                      {getOrderedItems(order).map((item) => {
                        const img = item.product?.images?.[0];
                        const isEditing = editingQty[item.id] !== undefined;
                        const isSaving  = savingItem === item.id;

                        const isEditingPrice = editingPrice[item.id] !== undefined;
                        const displayPrice = isEditingPrice ? parseFloat(editingPrice[item.id]) || item.price : item.price;

                        // Mostrar panel de asignación solo en cotizaciones PENDING sin variante asignada
                        // y únicamente si el producto realmente tiene variantes (undefined = aún cargando → mostrar por precaución)
                        const _cachedVariants = variantOptionsCache[item.productId];
                        const productHasVariants = _cachedVariants === undefined || _cachedVariants === null || _cachedVariants.length > 0;
                        const needsVariantAssign = order.paymentMethod === "COTIZACION"
                          && order.status === "PENDING"
                          && !item.variantId
                          && productHasVariants;

                        return (
                          <div key={item.id} className="bg-slate-50 rounded-xl p-4 space-y-3">
                          {/* Fila 1: imagen + nombre (card más grande, pedido del cliente) */}
                          <div className="flex items-start gap-4">
                            {/* Imagen — antes w-10 h-10, ahora más grande para ver bien el producto */}
                            <div className="w-24 h-24 rounded-xl overflow-hidden bg-white border border-slate-200 flex-shrink-0">
                              {img
                                ? <img src={getImageUrl(img)} alt="" className="w-full h-full object-contain p-1" />
                                : <div className="w-full h-full flex items-center justify-center text-3xl">📦</div>
                              }
                            </div>

                            {/* Nombre (link al detalle público) y precio estático */}
                            <div className="flex-1 min-w-0">
                              {/* Antes: <p ...>{item.product?.name}</p> — ahora es link a la vista del CLIENTE */}
                              {item.product?.slug || item.productId ? (
                                <a
                                  href={`/producto/${item.product?.slug || item.productId}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-base font-semibold text-slate-800 hover:text-blue-600 hover:underline transition-colors inline-flex items-start gap-1"
                                  title="Ver la publicación como la ve el cliente"
                                >
                                  <span>{item.product?.name || "Producto"}</span>
                                  <svg className="w-3.5 h-3.5 mt-1 flex-shrink-0 opacity-60" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                                  </svg>
                                </a>
                              ) : (
                                <p className="text-base font-semibold text-slate-800">{item.product?.name || "Producto"}</p>
                              )}
                              {item.variantLabel && item.variantLabel.split(" | ").map((v, vi) => (
                                <p key={vi} className="text-xs text-slate-500 mt-0.5">{v}</p>
                              ))}
                              <p className="text-sm text-slate-400 mt-1">{formatPrice(displayPrice)} c/u</p>

                              {/* Proveedor — editable (otro proveedor puede tener el mismo artículo). Muestra el
                                  mismo que la orden de compra y lo cambia donde está: en esta línea, en la
                                  variante o en el producto. Antes: siempre el del producto. */}
                              {(() => {
                                const src = supplierSource(item);
                                const actual = itemSupplier(item);
                                // Qué queda si se elige la primera opción (sacar el de la línea o el de la variante)
                                const debajo = src === "linea" ? (item.variant?.supplier ?? item.product?.supplier) : src === "variante" ? item.product?.supplier : null;
                                const primera = src === "linea" ? `El de siempre${debajo ? ` (${debajo.name})` : " (sin proveedor)"}`
                                  : src === "variante" ? `El del producto${debajo ? ` (${debajo.name})` : " (sin proveedor)"}`
                                  : "— Sin proveedor —";
                                return (
                                  <div className="flex items-center gap-2 mt-2 flex-wrap">
                                    <span className="text-xs text-slate-400">🚚 Proveedor:</span>
                                    <select
                                      value={actual?.id ?? ""}
                                      disabled={savingSupplier === item.id || !item.productId}
                                      onChange={(e) => handleChangeItemSupplier(order.id, item, e.target.value)}
                                      className="text-xs border border-slate-300 rounded-lg px-2 py-1 bg-white focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:opacity-50 max-w-[14rem]"
                                      title={src === "linea" ? "Proveedor elegido solo para este pedido (afecta su orden de compra)"
                                        : src === "variante" ? "Proveedor de esta variante (afecta la orden de compra de todos los pedidos)"
                                        : "Cambia el proveedor del producto (afecta la orden de compra)"}
                                    >
                                      <option value="">{primera}</option>
                                      {/* El proveedor actual aunque la lista no se haya podido leer (antes se veía "Sin proveedor") */}
                                      {actual && !suppliers.some((s) => String(s.id) === String(actual.id)) && (
                                        <option value={actual.id}>{actual.name}</option>
                                      )}
                                      {suppliers.map((s) => (
                                        <option key={s.id} value={s.id}>{s.name}</option>
                                      ))}
                                    </select>
                                    {src !== "producto" && (
                                      <span className="text-[11px] text-blue-600">{src === "linea" ? "solo este pedido" : "de la variante"}</span>
                                    )}
                                    {suppliersError && (
                                      <LoadErrorRetry compact message="No se pudo cargar la lista de proveedores" onRetry={loadSuppliers} />
                                    )}
                                    {savingSupplier === item.id && (
                                      <span className="text-xs text-slate-400">guardando...</span>
                                    )}
                                  </div>
                                );
                              })()}
                            </div>

                            {/* Eliminar item — siempre visible arriba a la derecha */}
                            <button
                              onClick={() => handleDeleteItem(order.id, item.id, item.product?.name || "Producto")}
                              disabled={isSaving}
                              className="p-1.5 text-red-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-40 flex-shrink-0"
                              title="Eliminar item"
                            >
                              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                              </svg>
                            </button>
                          </div>

                          {/* Fila 2: controles de cantidad, precio y subtotal — en fila separada para que entren en mobile */}
                          <div className="flex items-center gap-2 flex-wrap">
                            {/* Control de cantidad */}
                            <div className="flex items-center gap-1 flex-shrink-0">
                              <button
                                onClick={() => setEditingQty((p) => ({ ...p, [item.id]: String((editingQty[item.id] !== undefined ? parseInt(p[item.id]) : item.quantity) - 1) }))}
                                disabled={isSaving || (editingQty[item.id] !== undefined ? parseInt(editingQty[item.id]) <= 1 : item.quantity <= 1)}
                                className="w-7 h-7 rounded-lg bg-slate-200 hover:bg-slate-300 font-bold text-slate-700 disabled:opacity-40 transition-colors"
                              >−</button>
                              <input
                                type="number"
                                min="1"
                                value={editingQty[item.id] !== undefined ? editingQty[item.id] : item.quantity}
                                onChange={(e) => setEditingQty((p) => ({ ...p, [item.id]: e.target.value }))}
                                className="w-11 text-center text-sm font-semibold border border-slate-300 rounded-lg py-1 focus:outline-none focus:ring-2 focus:ring-blue-400"
                              />
                              <button
                                onClick={() => setEditingQty((p) => ({ ...p, [item.id]: String((p[item.id] !== undefined ? parseInt(p[item.id]) : item.quantity) + 1) }))}
                                disabled={isSaving}
                                className="w-7 h-7 rounded-lg bg-slate-200 hover:bg-slate-300 font-bold text-slate-700 disabled:opacity-40 transition-colors"
                              >+</button>
                            </div>

                            {/* Input de precio de lista (sin el descuento de la línea) */}
                            <div className="flex items-center gap-1 flex-shrink-0">
                              <span className="text-xs text-slate-400">$</span>
                              <input
                                type="number"
                                min="0"
                                step="0.01"
                                value={editingPrice[item.id] !== undefined ? editingPrice[item.id] : listaDeItem(item)}
                                onChange={(e) => {
                                  setEditingPrice((p) => ({ ...p, [item.id]: e.target.value }));
                                  if (editingQty[item.id] === undefined) {
                                    setEditingQty((p) => ({ ...p, [item.id]: String(item.quantity) }));
                                  }
                                }}
                                className="w-24 text-center text-sm border border-slate-300 rounded-lg py-1 px-1 focus:outline-none focus:ring-2 focus:ring-blue-400"
                                title="Precio unitario de lista para esta cotización"
                              />
                            </div>

                            {/* Descuento de esta línea: solo afecta a esta cotización */}
                            <div className="flex items-center gap-1 flex-shrink-0">
                              <span className="text-xs font-bold text-emerald-700">🏷</span>
                              <div className="relative">
                                <input
                                  type="number"
                                  min="0"
                                  max="100"
                                  step="1"
                                  placeholder="0"
                                  value={editingDesc[item.id] !== undefined ? editingDesc[item.id] : descDeItem(item)}
                                  onChange={(e) => {
                                    setEditingDesc((p) => ({ ...p, [item.id]: e.target.value }));
                                    if (editingQty[item.id] === undefined) {
                                      setEditingQty((p) => ({ ...p, [item.id]: String(item.quantity) }));
                                    }
                                  }}
                                  className={`w-16 text-center text-sm rounded-lg py-1 pl-1 pr-4 border-2 focus:outline-none focus:ring-2 focus:ring-emerald-400 ${
                                    parseFloat(editingDesc[item.id] !== undefined ? editingDesc[item.id] : descDeItem(item)) > 0
                                      ? "border-emerald-500 bg-emerald-50 text-emerald-800 font-bold"
                                      : "border-emerald-200 bg-emerald-50/40"
                                  }`}
                                  title="Descuento de este producto, solo para esta cotización"
                                />
                                <span className="absolute right-1 top-1/2 -translate-y-1/2 text-[10px] text-emerald-600 pointer-events-none">%</span>
                              </div>
                            </div>

                            {/* Subtotal (con el descuento de la línea ya aplicado) */}
                            {(() => {
                              const lista  = editingPrice[item.id] !== undefined ? editingPrice[item.id] : listaDeItem(item);
                              const desc   = editingDesc[item.id] !== undefined ? editingDesc[item.id] : descDeItem(item);
                              const unidad = precioFinalLinea(lista, desc);
                              const cant   = editingQty[item.id] !== undefined ? (parseInt(editingQty[item.id]) || 0) : item.quantity;
                              return (
                                <span className="text-sm font-bold text-slate-800 flex-shrink-0">
                                  {parseFloat(desc) > 0 && (
                                    <span className="text-emerald-600 font-semibold mr-1">{formatPrice(unidad)} c/u →</span>
                                  )}
                                  = {formatPrice(unidad * cant)}
                                </span>
                              );
                            })()}

                            {/* Estado del guardado. Antes acá aparecían los botones "OK" (guardar) y
                                "✕" (descartar) al tocar algo; ahora la línea se guarda sola (ver el
                                guardado automático junto a handleSaveQty). */}
                            {isSaving ? (
                              <span className="text-xs text-slate-400">guardando...</span>
                            ) : tieneCambios(item.id) && lineaEditada(item).error ? (
                              <span className="text-xs font-semibold text-amber-700">⚠ Sin guardar: {lineaEditada(item).error.toLowerCase()}</span>
                            ) : null}
                          </div>

                          {/* Costo mayor que el precio de venta (26/11/2026, ver utils/costCheck.js). Pasó con
                              un cargador: costo 45.000 en vez de 4.500, y la ganancia del pedido daba casi 0.
                              El costo es el de la línea si se cargó en el pedido; si no, el del producto. */}
                          {(() => {
                            const cur = item.currency || "ARS";
                            const costoLinea = item.cost != null;
                            const costo = costoLinea ? item.cost
                              : (item.product?.currency || "ARS") === cur ? (item.variant?.cost ?? item.product?.cost ?? null) : null;
                            const lista = editingPrice[item.id] !== undefined ? editingPrice[item.id] : listaDeItem(item);
                            const desc  = editingDesc[item.id] !== undefined ? editingDesc[item.id] : descDeItem(item);
                            const hit = costoSobrePrecio(costo, precioFinalLinea(lista, desc));
                            if (!hit) return null;
                            return (
                              <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                                <span className="font-bold">⚠ El costo ({formatPriceWithCurrency(hit.cost, cur)}) es mayor que el precio de venta ({formatPriceWithCurrency(hit.price, cur)}).</span>
                                {hit.ceroDeMas && <span className="font-bold"> ¿Tiene un cero de más?</span>}{" "}
                                {costoLinea
                                  ? "Corregilo en el detalle del pedido, con Modificar pedido."
                                  : "Corregilo en la ficha del producto (Productos)."}
                                <span className="text-red-600"> Solo lo ves vos, no el cliente.</span>
                              </p>
                            );
                          })()}

                          {/* Panel de asignación de variantes para cotizaciones mayoristas */}
                          {needsVariantAssign && (
                            <div className="border-t border-slate-200 pt-2">
                              {variantPanelOpen[item.id] ? (
                                <div className="space-y-2 bg-amber-50 border border-amber-200 rounded-xl p-3">
                                  <p className="text-xs font-bold text-amber-800">
                                    🎯 Indicar qué variante(s) se van a enviar — cantidad total: <span className="underline">{item.quantity} unid.</span>
                                  </p>
                                  {(() => {
                                    const variants = variantOptionsCache[item.productId];
                                    // Falló la carga: no es "sin variantes" (antes se confundían y se aprobaba sin asignar)
                                    if (variants === "error") return (
                                      <p className="text-xs text-red-600">
                                        No se pudieron cargar las variantes.{" "}
                                        <button type="button" onClick={() => loadQuoteItemVariants(item)} className="font-semibold underline">Reintentar</button>
                                      </p>
                                    );
                                    if (!variants) return <p className="text-xs text-slate-400">Cargando variantes...</p>;
                                    if (variants.length === 0) return <p className="text-xs text-slate-500 italic">Este producto no tiene variantes — no requiere asignación.</p>;
                                    const rows = variantAssignments[item.id] || [];
                                    const totalAssigned = rows.reduce((s, r) => s + (parseInt(r.quantity) || 0), 0);
                                    const ok = totalAssigned === item.quantity;
                                    const over = totalAssigned > item.quantity;
                                    const canAddRow = totalAssigned < item.quantity;
                                    return (
                                      <>
                                        {rows.map((row, idx) => (
                                          <div key={idx} className="flex items-center gap-2">
                                            <select
                                              value={row.variantId}
                                              onChange={(e) => updateAssignment(item.id, idx, "variantId", e.target.value)}
                                              className="flex-1 text-xs border border-slate-300 rounded-lg px-2 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-blue-400"
                                            >
                                              <option value="">— Seleccionar variante —</option>
                                              {variants.map((v) => {
                                                const combo = Array.isArray(v.combination) ? v.combination : JSON.parse(v.combination || "[]");
                                                const label = combo.map((c) => `${c.name}: ${c.value}`).join(" / ");
                                                return (
                                                  <option key={v.id} value={v.id}>
                                                    {label} (stock: {v.stockUnlimited ? "∞" : v.stock})
                                                  </option>
                                                );
                                              })}
                                            </select>
                                            <input
                                              type="number"
                                              min="1"
                                              max={item.quantity}
                                              value={row.quantity}
                                              onChange={(e) => updateAssignment(item.id, idx, "quantity", e.target.value)}
                                              className="w-16 text-center text-xs border border-slate-300 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-400"
                                            />
                                            {rows.length > 1 && (
                                              <button onClick={() => removeAssignmentRow(item.id, idx)} className="text-red-400 hover:text-red-600 text-xs font-bold">✕</button>
                                            )}
                                          </div>
                                        ))}
                                        <div className="flex items-center gap-3 flex-wrap">
                                          <button
                                            onClick={() => addAssignmentRow(item.id, item)}
                                            disabled={!canAddRow}
                                            className="text-xs border border-blue-400 text-blue-600 hover:bg-blue-50 px-2 py-1 rounded-lg font-medium disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                                          >
                                            + Agregar otra variante
                                          </button>
                                          {over ? (
                                            <span className="text-xs font-bold text-red-600 bg-red-100 px-2 py-1 rounded-lg">
                                              ⚠ Excede la cantidad ({totalAssigned} &gt; {item.quantity}) — eliminá {totalAssigned - item.quantity} fila(s)
                                            </span>
                                          ) : ok ? (
                                            <span className="text-xs font-bold text-green-700 bg-green-100 px-2 py-1 rounded-lg">
                                              ✓ Asignación completa
                                            </span>
                                          ) : (
                                            <span className="text-xs font-semibold text-orange-600">
                                              Asignado: {totalAssigned} / {item.quantity}
                                            </span>
                                          )}
                                        </div>
                                      </>
                                    );
                                  })()}
                                </div>
                              ) : (
                                <button
                                  onClick={() => openVariantPanel(item)}
                                  className="w-full flex items-center justify-center gap-2 py-2 px-4 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold transition-colors shadow-sm"
                                >
                                  🎯 Asignar variante a enviar — OBLIGATORIO antes de aprobar
                                </button>
                              )}
                            </div>
                          )}
                          </div>
                        );
                      })}

                      {/* ── Agregar un producto a esta cotización ────────────────────── */}
                      {order.status !== "CANCELLED" && (() => {
                        const sel = addProductSel[order.id] || { product: null, search: "", quantity: 1 };
                        const isAdding = addingProduct === order.id;
                        // Mismo criterio de relevancia que la venta manual: primero los que EMPIEZAN
                        // con lo tipeado, después el resto alfabético (insensible a mayúsculas/tildes).
                        const normName = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                        const term = normName(sel.search);
                        // Por palabras: todas tienen que estar en el nombre, en cualquier orden
                        // ("cable iphone" → "CABLE USB A IPHONE..."). Antes: frase entera pegada.
                        const words = term.split(/\s+/).filter(Boolean);
                        const matches = words.length === 0 ? [] : (allProducts || []).filter((p) =>
                          words.every((w) => normName(p.name).includes(w)) ||
                          (p.sku && normName(p.sku).includes(term))
                        ).sort((a, b) => {
                          const aS = normName(a.name).startsWith(term) ? 0 : 1;
                          const bS = normName(b.name).startsWith(term) ? 0 : 1;
                          if (aS !== bS) return aS - bS;
                          return normName(a.name).localeCompare(normName(b.name));
                        });  // sin slice: se listan todas las coincidencias (la lista scrollea)

                        return (
                          <div className="border-2 border-dashed border-slate-300 rounded-xl p-3 space-y-2">
                            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Agregar producto</p>
                            {/* 01/12/2026: catálogo que no se pudo leer (antes: buscador sin resultados, sin aviso) */}
                            {catalogStatus === "error" && (
                              <LoadErrorRetry compact message="No se pudo cargar el catálogo de productos" onRetry={loadAllProducts} />
                            )}
                            <div className="flex gap-2 flex-wrap items-start">
                              <div className="relative flex-1 min-w-[14rem]">
                                <input
                                  value={sel.product ? sel.product.name : sel.search}
                                  onChange={(e) => setAddProductSel((prev) => ({
                                    ...prev,
                                    [order.id]: { ...sel, product: null, search: e.target.value },
                                  }))}
                                  placeholder="Buscar producto por nombre o SKU..."
                                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                                />
                                {matches.length > 0 && !sel.product && (
                                  <div className="absolute top-full left-0 right-0 bg-white border border-slate-200 rounded-xl shadow-lg z-20 mt-1 max-h-80 overflow-y-auto">
                                    <div className="sticky top-0 bg-slate-50 border-b border-slate-200 px-3 py-1 text-[11px] text-slate-500">
                                      {matches.length} {matches.length === 1 ? "resultado" : "resultados"}
                                    </div>
                                    {matches.map((p) => (
                                      <button
                                        key={p.id}
                                        type="button"
                                        onClick={() => setAddProductSel((prev) => ({
                                          ...prev,
                                          [order.id]: { ...sel, product: p, search: p.name },
                                        }))}
                                        className="w-full text-left px-3 py-2 text-sm hover:bg-blue-50 flex items-center gap-2"
                                      >
                                        {p.images?.[0]
                                          ? <img src={getImageUrl(p.images[0])} alt="" className="w-9 h-9 rounded-lg object-cover border border-slate-200 flex-shrink-0" />
                                          : <span className="w-9 h-9 rounded-lg bg-slate-100 flex items-center justify-center text-base flex-shrink-0">📦</span>}
                                        <span className="font-medium text-slate-700 truncate flex-1">{p.name}</span>
                                        {/* Antes: formatPrice(p.price) — el de lista minorista y en pesos, aunque la
                                            cotización fuera mayorista, hubiera campaña o el producto fuera en dólares.
                                            Ahora el que va a cobrar el servidor al agregarlo (sin tramos por cantidad). */}
                                        <span className="text-xs text-slate-500 shrink-0">
                                          {formatPriceWithCurrency(priceParts(p, null, order.customerType === "MAYORISTA").price, p.currency || "ARS")}
                                        </span>
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                              <input
                                type="number"
                                min="1"
                                value={sel.quantity}
                                onChange={(e) => setAddProductSel((prev) => ({
                                  ...prev,
                                  [order.id]: { ...sel, quantity: e.target.value },
                                }))}
                                className="w-20 px-3 py-2 border border-slate-300 rounded-lg text-sm text-center focus:outline-none focus:ring-2 focus:ring-blue-500"
                                title="Cantidad"
                              />
                              <button
                                type="button"
                                onClick={() => handleAddProductToOrder(order.id)}
                                disabled={!sel.product || isAdding}
                                className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                              >
                                {isAdding ? "Agregando..." : "+ Agregar"}
                              </button>
                            </div>
                            <p className="text-xs text-slate-400">
                              El precio se toma del producto según el tipo de cliente; después podés editarlo en la línea.
                            </p>
                          </div>
                        );
                      })()}

                      {/* ── Descuento sobre toda la cotización ──
                          Va aparte del descuento de cada producto y solo afecta a esta cotización:
                          ni el precio del catálogo ni el de otros pedidos cambian. */}
                      {order.status !== "CANCELLED" && (() => {
                        const d = descGeneral[order.id] || {
                          type:  order.manualDiscountType || "PERCENTAGE",
                          value: order.manualDiscountValue ? String(order.manualDiscountValue) : "",
                        };
                        const T = getOrderTotals(order);
                        return (
                          <div className="border border-dashed border-emerald-300 bg-emerald-50/40 rounded-xl p-3 mt-3">
                            <p className="text-xs font-bold text-emerald-700 uppercase tracking-wide mb-2">🏷 Descuento general de la cotización</p>
                            <div className="flex gap-2 items-center flex-wrap">
                              <select
                                value={d.type}
                                onChange={(e) => setDescGeneral((p) => ({ ...p, [order.id]: { ...d, type: e.target.value } }))}
                                className="px-3 py-2 border-2 border-emerald-200 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-emerald-400"
                              >
                                <option value="PERCENTAGE">Porcentaje (%)</option>
                                <option value="FIXED">Monto fijo ($)</option>
                              </select>
                              <input
                                type="number"
                                min="0"
                                step="0.01"
                                value={d.value}
                                onChange={(e) => setDescGeneral((p) => ({ ...p, [order.id]: { ...d, value: e.target.value } }))}
                                placeholder={d.type === "PERCENTAGE" ? "0 %" : "$ 0"}
                                className="w-28 px-3 py-2 border-2 border-emerald-200 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-emerald-400"
                              />
                              {/* Antes acá iba el botón "Aplicar"; ahora se guarda solo al dejar de escribir. */}
                              {savingDesc === order.id && (
                                <span className="text-xs text-slate-400">guardando...</span>
                              )}
                            </div>

                            {/* Desglose: antes era un solo número que juntaba el descuento de cada
                                producto con el general y no se podía saber de dónde salía cada parte. */}
                            {(T.ars.discount > 0 || T.usd.discount > 0) && (() => {
                              const par = (ars, usd) => `${formatPrice(ars)}${usd > 0 ? ` / ${formatPriceWithCurrency(usd, "USD")}` : ""}`;
                              return (
                                <div className="mt-2 pt-2 border-t border-emerald-200/70 text-xs space-y-0.5 max-w-sm">
                                  <div className="flex justify-between gap-4">
                                    <span className="text-slate-500">Subtotal (precio de lista)</span>
                                    <span className="text-slate-700 font-medium">{par(T.ars.subtotal, T.usd.subtotal)}</span>
                                  </div>
                                  {(T.ars.line > 0 || T.usd.line > 0) && (
                                    <div className="flex justify-between gap-4 text-emerald-700">
                                      <span>Descuento en productos</span>
                                      <span className="font-semibold">−{par(T.ars.line, T.usd.line)}</span>
                                    </div>
                                  )}
                                  {/* Descuento por monto (Black Friday): solo en pesos */}
                                  {T.ars.promo > 0 && (
                                    <div className="flex justify-between gap-4 text-emerald-700">
                                      <span>🎉 {promoLabel(order)}</span>
                                      <span className="font-semibold">−{formatPrice(T.ars.promo)}</span>
                                    </div>
                                  )}
                                  {(T.ars.coupon > 0 || T.usd.coupon > 0) && (
                                    <div className="flex justify-between gap-4 text-emerald-700">
                                      <span>Cupón{order.coupon?.code ? ` ${order.coupon.code}` : ""}</span>
                                      <span className="font-semibold">−{par(T.ars.coupon, T.usd.coupon)}</span>
                                    </div>
                                  )}
                                  {(T.ars.manual > 0 || T.usd.manual > 0) && (
                                    <div className="flex justify-between gap-4 text-emerald-700">
                                      <span>
                                        Descuento general
                                        {order.manualDiscountType === "PERCENTAGE" && order.manualDiscountValue
                                          ? ` (${order.manualDiscountValue}%)` : ""}
                                      </span>
                                      <span className="font-semibold">−{par(T.ars.manual, T.usd.manual)}</span>
                                    </div>
                                  )}
                                  <div className="flex justify-between gap-4 pt-1 border-t border-emerald-200/70 text-slate-800 font-bold">
                                    <span>Total</span>
                                    <span>{par(T.ars.total, T.usd.total)}</span>
                                  </div>
                                </div>
                              );
                            })()}
                            <p className="text-xs text-slate-400 mt-1.5">
                              Se aplica sobre el subtotal, además del descuento de cada producto, y se guarda solo al
                              dejar de escribir. Dejalo vacío para sacarlo. Vale solo para esta cotización.
                            </p>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Acciones */}
                    <div className="flex gap-2 flex-wrap items-center pt-2 border-t border-slate-100">
                      {/* Actualizar cotización — solo si hay cambios sin publicar */}
                      {dirtyOrders.has(order.id) && order.status !== "CANCELLED" && (
                        <button
                          onClick={() => openNoteModal(order.id, "publish")}
                          disabled={publishing === order.id}
                          className="px-4 py-1.5 rounded-lg text-xs font-bold bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-60 transition-colors"
                        >
                          {publishing === order.id ? "Publicando..." : "📤 Actualizar cotización"}
                        </button>
                      )}

                      {/* Aprobar cotización — no mostrar si ya está aprobada o cancelada */}
                      {order.status !== "QUOTE_APPROVED" && order.status !== "APPROVED" && order.status !== "CANCELLED" && (() => {
                        const blocked = isApproveBlocked(order);
                        return (
                          <button
                            onClick={() => openNoteModal(order.id, "approve")}
                            disabled={publishing === order.id || blocked}
                            title={blocked ? "Asigná las variantes de todos los productos antes de aprobar" : undefined}
                            className={`px-4 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                              blocked
                                ? "bg-slate-300 text-slate-500 cursor-not-allowed"
                                : "bg-green-600 text-white hover:bg-green-700 disabled:opacity-60"
                            }`}
                          >
                            {blocked ? "⏳ Asignar variantes primero" : "✅ Aprobar cotización"}
                          </button>
                        );
                      })()}

                      {/* Eliminar */}
                      <button
                        onClick={() => handleDelete(order)}
                        className="ml-auto px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-50 text-red-600 hover:bg-red-100"
                      >
                        🗑 Eliminar cotización
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Modal de nota al publicar/aprobar */}
        {noteModal && (
          <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4">
              <h3 className="font-bold text-slate-800 text-lg">
                {noteModal.action === "approve" ? "✅ Aprobar cotización" : "📤 Publicar cambios al cliente"}
              </h3>
              {/* Antes en "publish" decía solo: "El cliente recibirá una notificación con los cambios".
                  Ahora también se puede publicar sin avisarle, así que el texto lo aclara. */}
              <p className="text-sm text-slate-500">
                {noteModal.action === "approve"
                  ? "Podés aprobarla notificando al cliente (recibe un aviso y puede pagar) o sin notificar (solo cambia el estado)."
                  : "Podés publicar los cambios notificando al cliente (recibe un aviso) o sin notificar (los cambios quedan igual publicados en su cotización)."}
              </p>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  Nota para el cliente (opcional)
                </label>
                <textarea
                  value={noteText}
                  onChange={(e) => setNoteText(e.target.value)}
                  placeholder="Ej: Ajustamos las cantidades según disponibilidad de stock..."
                  className="w-full border border-slate-300 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400 resize-none"
                  rows={3}
                />
              </div>
              <div className="flex gap-2 flex-wrap">
                <button
                  onClick={() => { setNoteModal(null); setNoteText(""); }}
                  disabled={publishing === noteModal.orderId}
                  className="flex-1 min-w-[6rem] px-4 py-2 border border-slate-200 rounded-xl text-sm font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-60"
                >
                  Cancelar
                </button>
                {/* Opción "sin notificar" — antes existía solo al aprobar; ahora también al publicar
                    cambios, para poder actualizar la cotización sin mandarle aviso al cliente. */}
                <button
                  onClick={() => handleConfirmAction(false)}
                  disabled={publishing === noteModal.orderId}
                  className={`flex-1 min-w-[9rem] px-4 py-2 rounded-xl text-sm font-bold border-2 disabled:opacity-60 ${
                    noteModal.action === "approve"
                      ? "border-green-600 text-green-700 hover:bg-green-50"
                      : "border-blue-600 text-blue-700 hover:bg-blue-50"
                  }`}
                >
                  {noteModal.action === "approve" ? "Aprobar sin notificar" : "Publicar sin notificar"}
                </button>
                <button
                  onClick={() => handleConfirmAction(true)}
                  disabled={publishing === noteModal.orderId}
                  className={`flex-1 min-w-[9rem] px-4 py-2 rounded-xl text-sm font-bold text-white disabled:opacity-60 ${
                    noteModal.action === "approve" ? "bg-green-600 hover:bg-green-700" : "bg-blue-600 hover:bg-blue-700"
                  }`}
                >
                  {noteModal.action === "approve" ? "Aprobar y notificar" : "Publicar y notificar"}
                </button>
              </div>
            </div>
          </div>
        )}
      </AdminLayout>
    );
  }

  return (
    <AdminLayout title="Órdenes">
      <div className="space-y-6">
        {/* Pestañas: ventas de la web / de Mercado Libre (09/12/2026). Son las mismas del menú de la izquierda
            ("Todos los pedidos" y "Ventas de Mercado Libre"). */}
        <div className="flex gap-1 border-b border-slate-200">
          {[{ key: "", label: "Ventas de la web" }, { key: "mercadolibre", label: "Ventas de Mercado Libre" }].map(({ key, label }) => {
            const active = (key === "mercadolibre") === isMl;
            return (
              <button
                key={key || "web"}
                type="button"
                onClick={() => { if (!active) navigate(key ? `/admin/ordenes?tab=${key}` : "/admin/ordenes"); }}
                className={`-mb-px px-4 py-2 text-sm font-semibold border-b-2 transition-colors ${
                  active ? "border-blue-600 text-blue-700" : "border-transparent text-slate-500 hover:text-slate-800"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        {/* Fila superior: Nueva venta + Buscador + Sort + Tipo */}
        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => openManualModal("SALE")}
            className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-semibold hover:bg-emerald-700 transition-colors whitespace-nowrap"
          >
            + Nueva venta
          </button>
          <button
            onClick={() => openManualModal("QUOTE")}
            className="bg-white border border-slate-300 text-slate-700 px-4 py-2 rounded-lg text-sm font-semibold hover:bg-slate-50 transition-colors whitespace-nowrap"
          >
            + Nueva cotización
          </button>

          <div className="w-px h-6 bg-slate-200 mx-1" />

          {/* Buscador por nombre o número de orden */}
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11A6 6 0 1 1 5 11a6 6 0 0 1 12 0z" />
            </svg>
            <input
              type="text"
              value={filterSearch}
              onChange={(e) => { setFilterSearch(e.target.value); setPage(1); setMlPage(1); }}
              placeholder={isMl ? "Buscar comprador o # de venta..." : "Buscar cliente o #orden..."}
              className="w-full pl-9 pr-3 py-2 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
            />
            {filterSearch && (
              <button
                onClick={() => { setFilterSearch(""); setPage(1); setMlPage(1); }}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
              >
                ✕
              </button>
            )}
          </div>

          {/* Sort por fecha */}
          <button
            onClick={() => { setFilterSort((s) => s === "desc" ? "asc" : "desc"); setPage(1); setMlPage(1); }}
            className="flex items-center gap-1.5 px-3 py-2 border border-slate-200 rounded-lg text-sm font-medium text-slate-700 hover:border-blue-400 bg-white whitespace-nowrap transition-colors"
            title={filterSort === "desc" ? "Mostrando más nuevos primero" : "Mostrando más viejos primero"}
          >
            {filterSort === "desc" ? (
              <>↓ Más nuevo</>
            ) : (
              <>↑ Más viejo</>
            )}
          </button>

          {/* Filtro Minorista / Mayorista (las ventas de Mercado Libre son todas minoristas: ahí no va) */}
          {!isMl && <div className="flex rounded-lg border border-slate-200 overflow-hidden text-sm bg-white">
            {[{ value: "", label: "Todos" }, { value: "MINORISTA", label: "Minorista" }, { value: "MAYORISTA", label: "Mayorista" }].map(({ value, label }) => (
              <button
                key={value}
                onClick={() => { setFilterType(value); setPage(1); }}
                className={`px-3 py-2 font-medium transition-colors ${
                  filterType === value
                    ? "bg-blue-600 text-white"
                    : "text-slate-600 hover:bg-slate-50"
                }`}
              >
                {label}
              </button>
            ))}
          </div>}
        </div>

        {/* Filtros por estado. En Mercado Libre, los de sus ventas (los de la web no corresponden). */}
        <div className="flex gap-2 flex-wrap">
          {(isMl
            ? [{ value: "", label: "Todas" }, { value: "paid", label: "Pagadas" }, { value: "cancelled", label: "Canceladas" }, { value: "returned", label: "Devueltas" }]
            : [{ value: "", label: "Todas" }, ...Object.entries(STATUS_CONFIG).map(([v, c]) => ({ value: v, label: c.label }))]
          ).map(
            ({ value, label }) => (
              <button
                key={value}
                onClick={() => {
                  if (isMl) {
                    if (mlUncounted) navigate("/admin/ordenes?tab=mercadolibre"); // sale del filtro del Dashboard
                    setMlStatus(value); setMlPage(1);
                  } else { setFilterStatus(value); setPage(1); }
                }}
                className={`px-4 py-2 rounded-lg text-sm font-semibold transition-colors ${
                  (isMl ? !mlUncounted && mlStatus : filterStatus) === value
                    ? "bg-blue-600 text-white"
                    : "bg-white border border-slate-200 text-slate-700 hover:border-blue-400"
                }`}
              >
                {label}
              </button>
            )
          )}
        </div>

        {/* Barra de acciones masivas (aparece solo si hay algo seleccionado; son pedidos de la web) */}
        {!isMl && checkedIds.length > 0 && (
          // Antes esta barra era roja (solo servía para borrar). Ahora también imprime y genera la
          // OC combinada, así que se vuelve neutral.
          <div className="flex items-center gap-3 flex-wrap bg-slate-100 border border-slate-300 rounded-xl px-5 py-3">
            <span className="text-sm font-semibold text-slate-700">
              {checkedIds.length} orden{checkedIds.length > 1 ? "es" : ""} seleccionada{checkedIds.length > 1 ? "s" : ""}
            </span>
            <div className="ml-auto flex items-center gap-2 flex-wrap">
              {/* Imprimir todas juntas — cada orden en su hoja, sin mezclarse */}
              <button
                onClick={handleBulkPrint}
                className="text-sm py-1.5 px-4 rounded-lg font-semibold bg-slate-700 text-white hover:bg-slate-800 transition-colors flex items-center gap-1.5"
                title="Imprimir las órdenes seleccionadas (cada una en su hoja)"
              >
                🖨️ Imprimir {checkedIds.length}
              </button>
              {/* OC combinada — productos de todas las órdenes agrupados por proveedor */}
              <button
                onClick={handleBulkOC}
                className="text-sm py-1.5 px-4 rounded-lg font-semibold bg-amber-500 text-white hover:bg-amber-600 transition-colors flex items-center gap-1.5"
                title="Orden de compra combinada: junta los productos de todas las órdenes por proveedor"
              >
                🛒 OC combinada
              </button>
              <button
                onClick={handleBulkDelete}
                disabled={bulkDeleting}
                className="btn-danger text-sm py-1.5 px-4"
              >
                {bulkDeleting ? "Eliminando..." : `Eliminar ${checkedIds.length}`}
              </button>
              <button
                onClick={() => setCheckedIds([])}
                className="text-sm text-slate-500 hover:text-slate-800"
              >
                Cancelar
              </button>
            </div>
          </div>
        )}

        {/* Antes: en "Todos los pedidos" (!isCotizaciones), junto con los pedidos de la web. El error de la lista
            se muestra adentro de la tabla. */}
        {isMl && mlInfo && (
          <MlSalesBar info={mlInfo} error="" busy={mlBusy} onRefresh={refreshMlSales} onRetry={fetchMlSales} />
        )}
        {mlUncounted && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            {(() => {
              const n = mlPagination && !mlLoading && !mlError ? mlPagination.total : null;
              return (
                <span>
                  Solo {n == null ? "las ventas" : n === 1 ? "la venta" : `las ${n} ventas`} que <b>no suma{n === 1 ? "" : "n"} en el Dashboard</b>{uncountedRange(mlUncounted)}
                  {n != null && mlInfo?.uncountedNet != null ? ` (te dejaron ${formatPriceWithCurrency(mlInfo.uncountedNet, "ARS")})` : ""}.
                  {" "}Abajo de cada una dice qué le falta: vincular el producto, cargarle el costo, elegir la zona de la moto o revisar si llegó bien una devolución.
                </span>
              );
            })()}
            <button type="button" onClick={() => navigate("/admin/ordenes?tab=mercadolibre")} className="ml-auto px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-xs font-semibold text-amber-900 hover:bg-amber-100">
              Ver todas las ventas
            </button>
          </div>
        )}
        {isMl && (
          <MlLabelsBar
            count={mlLabelSel.length}
            printableCount={mlPrintable.length}
            busy={mlLabelBusy}
            onZip={() => getMlLabels("zip")}
            onPdf={() => getMlLabels("pdf")}
            onSelectAll={() => setMlLabelSel(mlPrintable.map((s) => s.orderId).slice(0, 50))}
            onClear={() => setMlLabelSel([])}
          />
        )}
        {mlOpen && <MlSaleModal orderId={mlOpen} onClose={() => setMlOpen(null)} onChanged={fetchMlSales} />}

        {/* Tabla */}
        {/* Wrapper relativo (sin overflow) para poder anclar las flechas laterales con sticky */}
        <div className="relative">
        <div className="card overflow-hidden">
          <div ref={tableScrollRef} onScroll={updateTableArrows} className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-slate-500 text-xs uppercase tracking-wide border-b border-slate-200 bg-slate-50">
                  {/* Checkbox seleccionar todos */}
                  {/* En Mercado Libre las casillas son para las etiquetas: "Elegir todas" está arriba de la tabla */}
                  <th className="px-4 py-3 w-10">
                    {!isMl && <input
                      type="checkbox"
                      checked={allChecked}
                      ref={(el) => { if (el) el.indeterminate = someChecked; }}
                      onChange={toggleAll}
                      className="w-4 h-4 accent-blue-600 cursor-pointer"
                    />}
                  </th>
                  <th className="px-4 py-3">#</th>
                  <th className="px-4 py-3">Cliente</th>
                  <th className="px-4 py-3 hidden lg:table-cell">Tipo</th>
                  <th className="px-4 py-3 hidden lg:table-cell">Canal</th>
                  <th className="px-4 py-3 hidden sm:table-cell">Pago</th>
                  <th className="px-4 py-3 hidden lg:table-cell">Entrega</th>
                  <th className="px-4 py-3">Total</th>
                  <th className="px-4 py-3">Estado</th>
                  <th className="px-4 py-3 hidden sm:table-cell">Fecha</th>
                  <th className="px-4 py-3 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody>
                {listLoading ? (
                  <tr>
                    <td colSpan={11} className="px-6 py-12 text-center">
                      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto" />
                    </td>
                  </tr>
                ) : isMl && mlError ? (
                  <tr>
                    <td colSpan={11} className="px-6 py-8">
                      <LoadErrorRetry message={`No se pudieron cargar las ventas de Mercado Libre: ${mlError}`} detail="No es que no haya: el servidor no respondió." onRetry={fetchMlSales} />
                    </td>
                  </tr>
                ) : !isMl && ordersError ? (
                  // 01/12/2026: antes un error caía en "No hay órdenes con este filtro."
                  <tr>
                    <td colSpan={11} className="px-6 py-8">
                      <LoadErrorRetry message="No se pudieron cargar los pedidos" detail="No es que no haya: el servidor no respondió." onRetry={fetchOrders} />
                    </td>
                  </tr>
                ) : orderRows.length === 0 ? (
                  <tr>
                    <td colSpan={11} className="px-6 py-12 text-center text-slate-400">
                      {mlUncounted ? "No queda ninguna venta sin contar en ese período: ya suman todas en el Dashboard." : isMl ? "No hay ventas de Mercado Libre con este filtro." : "No hay órdenes con este filtro."}
                    </td>
                  </tr>
                ) : (
                  orderRows.map((row) => {
                    // Venta de Mercado Libre: su propia fila, resaltada (no es un pedido de la tienda)
                    if (row.sale) return <MlSaleRow key={`ml-${row.sale.orderId}`} sale={row.sale} onOpen={() => setMlOpen(row.sale.orderId)} selected={mlLabelSel.includes(row.sale.orderId)} onToggleSelect={toggleMlLabel} />;
                    const order = row.order;
                    const status = STATUS_CONFIG[order.status];
                    const isChecked = checkedIds.includes(order.id);
                    // NUEVO se muestra para cualquier pedido "vigente" no visto: PENDING (sin pagar),
                    // QUOTE_APPROVED (efectivo/transferencia/cotización aprobada), APPROVED (pagado por MP),
                    // PAYMENT_REVIEW (revisión de pago). CANCELLED/REJECTED quedan afuera — ya no requieren atención.
                    const isNew = !order.seenByAdmin && ["PENDING", "QUOTE_APPROVED", "APPROVED", "PAYMENT_REVIEW"].includes(order.status);
                    return (
                      <tr
                        key={order.id}
                        className={`border-b transition-colors ${
                          isChecked ? "bg-red-50 border-red-100"
                          : isNew    ? "bg-blue-50/60 border-blue-100 hover:bg-blue-50"
                          :            "border-slate-50 hover:bg-slate-50"
                        }`}
                      >
                        <td className="px-4 py-3">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleCheck(order.id)}
                            className="w-4 h-4 accent-blue-600 cursor-pointer"
                          />
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            {/* Antes era un <span> no clickeable. Ahora el número de orden lleva al
                                detalle completo (/admin/ordenes/:id) y marca la orden como vista. */}
                            <button
                              type="button"
                              onClick={() => {
                                if (!order.seenByAdmin) {
                                  ordersApi.markSeen(order.id).catch(() => {});
                                  setOrders((prev) => prev.map((o) => o.id === order.id ? { ...o, seenByAdmin: true } : o));
                                  if (order.paymentMethod === "COTIZACION") decrementBadge("cotizaciones");
                                  else if (order.status === "PENDING") decrementBadge("ordenesPendientes");
                                }
                                navigate(`/admin/ordenes/${order.id}`);
                              }}
                              className="font-mono font-bold text-blue-600 hover:text-blue-800 hover:underline cursor-pointer"
                              title="Ver detalle de la orden"
                            >
                              #{order.id}
                            </button>
                            {isNew && (
                              <span className="text-[10px] font-bold bg-blue-500 text-white px-1.5 py-0.5 rounded-full leading-none">NUEVO</span>
                            )}
                          </div>
                        </td>
                        {/* Columna Cliente: solo nombre y email */}
                        <td className="px-4 py-3">
                          <p className="font-semibold text-slate-800">{order.customerName}</p>
                          {order.customerEmail && (
                            <p className="text-xs text-slate-400">{order.customerEmail}</p>
                          )}
                        </td>
                        {/* Columna Tipo: Minorista / Mayorista */}
                        <td className="px-4 py-3 hidden lg:table-cell">
                          {(() => {
                            const t = TYPE_LABEL[order.customerType] || TYPE_LABEL.MINORISTA;
                            return (
                              <span className={`text-xs font-semibold px-2 py-1 rounded-full ${t.color}`}>
                                {t.label}
                              </span>
                            );
                          })()}
                        </td>
                        {/* Columna Canal: Web, Mostrador, WhatsApp, etc. */}
                        <td className="px-4 py-3 hidden lg:table-cell">
                          {(() => {
                            const ch = CHANNEL_LABEL[order.salesChannel] || CHANNEL_LABEL.WEB;
                            return (
                              <span className="text-xs font-medium text-slate-600 whitespace-nowrap">
                                {ch.icon} {ch.label}
                              </span>
                            );
                          })()}
                        </td>
                        {/* Columna Pago: Efectivo, Transferencia, MercadoPago */}
                        <td className="px-4 py-3 hidden sm:table-cell">
                          {(() => {
                            const pm = PAYMENT_LABEL[order.paymentMethod] || PAYMENT_LABEL.EFECTIVO;
                            return (
                              <span className="text-xs font-medium text-slate-600 whitespace-nowrap">
                                {pm.icon} {pm.label}
                              </span>
                            );
                          })()}
                        </td>
                        {/* Columna Entrega: Retiro en local / Acordar envío */}
                        <td className="px-4 py-3 hidden lg:table-cell">
                          {(() => {
                            const sh = SHIPPING_LABEL[order.shippingMethod] || SHIPPING_LABEL.RETIRO;
                            return (
                              <span className="text-xs font-medium text-slate-600 whitespace-nowrap">
                                {sh.icon} {sh.label}
                                {/* La moto con su día: es lo que hay que despachar hoy */}
                                {order.shippingMethod === "MOTO" && order.shippingAddress?.deliveryDate && (
                                  <span className="block text-[11px] font-normal text-slate-400">{formatDeliveryDate(order.shippingAddress.deliveryDate)}</span>
                                )}
                              </span>
                            );
                          })()}
                        </td>
                        <td className="px-4 py-3 font-semibold">
                          {/* Idem: cada moneda en su renglon, nunca sumadas. */}
                          {(() => { const t = getOrderTotals(order); return (
                            <>
                              {(!t.hasUsd || t.ars.total > 0) && <div>{formatPrice(t.ars.total)}</div>}
                              {t.hasUsd && <div>{formatPriceWithCurrency(t.usd.total, "USD")}</div>}
                            </>
                          ); })()}
                        </td>
                        <td className="px-4 py-3">
                          {/* Badge de estado — en mobile solo muestra el icono para ahorrar espacio */}
                          <span className={`px-2 py-1 rounded-full text-xs font-semibold whitespace-nowrap ${status.color}`}>
                            <span className="sm:hidden">{status.icon}</span>
                            <span className="hidden sm:inline">{status.icon} {status.label}</span>
                          </span>
                        </td>
                        <td className="px-4 py-3 text-slate-500 text-xs hidden sm:table-cell">{formatDate(order.createdAt)}</td>
                        <td className="px-4 py-3">
                          <div className="flex gap-2 justify-end">
                            <button
                              onClick={() => handlePrint(order)}
                              className="px-3 py-1.5 rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200 text-xs font-semibold flex items-center gap-1"
                              title="Imprimir orden"
                            >
                              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
                              </svg>
                              {/* "Imprimir" → reemplazado por solo el ícono (impresora) para ahorrar espacio */}
                            </button>
                            {/* Orden de compra a proveedores — abre la vista de selección de productos */}
                            <button
                              onClick={() => navigate(`/admin/ordenes/${order.id}/compra`)}
                              className="px-3 py-1.5 rounded-lg bg-amber-100 text-amber-800 hover:bg-amber-200 text-xs font-semibold flex items-center gap-1"
                              title="Generar orden de compra a proveedores"
                            >
                              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 100 4 2 2 0 000-4zm-8 2a2 2 0 11-4 0 2 2 0 014 0z" />
                              </svg>
                              {/* Antes: "Comprar" → "Orden de compra" → ahora "OC" (abreviatura) para ocupar menos
                                  espacio en la fila. El ícono de carrito + el tooltip ("Generar orden de compra a
                                  proveedores") mantienen el significado. */}
                              OC
                            </button>
                            {/* Antes: abría un modal chico con un resumen, y ahí adentro había otro botón
                                "Ver detalle completo" que recién llevaba a /admin/ordenes/:id — llegar al
                                detalle real costaba dos clics. Ahora navega directo (igual que el #id de la
                                primera columna) y ese modal intermedio se eliminó. */}
                            <button
                              onClick={() => {
                                if (!order.seenByAdmin) {
                                  ordersApi.markSeen(order.id).catch(() => {});
                                  // Actualizar estado local para quitar el badge NUEVO de la fila inmediatamente
                                  setOrders((prev) => prev.map((o) => o.id === order.id ? { ...o, seenByAdmin: true } : o));
                                  if (order.paymentMethod === "COTIZACION") {
                                    decrementBadge("cotizaciones");
                                  } else if (order.status === "PENDING") {
                                    decrementBadge("ordenesPendientes");
                                  }
                                }
                                navigate(`/admin/ordenes/${order.id}`);
                              }}
                              className="px-3 py-1.5 rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200 text-xs font-semibold"
                            >
                              Ver detalle
                            </button>
                            <button
                              onClick={() => handleDelete(order)}
                              className="px-3 py-1.5 rounded-lg bg-red-50 text-red-700 hover:bg-red-100 text-xs font-semibold flex items-center"
                              title="Eliminar orden"
                            >
                              {/* "Eliminar" → reemplazado por ícono de tacho para ahorrar espacio */}
                              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                              </svg>
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Flechas laterales para el scroll horizontal — position: fixed, centradas verticalmente,
            siempre a mano sin bajar hasta la barra del fondo (no se pierde la fila que se mira).
            Aparecen solo si hay desborde hacia ese lado (canLeft / canRight). */}
        {tableArrows.canLeft && (
          <button
            type="button"
            onClick={() => scrollTableBy(-1)}
            aria-label="Desplazar la tabla a la izquierda"
            // Centrada SOBRE el borde izquierdo de la tabla (mitad en el margen de afuera) para no
            // tapar los datos. clamp a 22px para que nunca se salga de la pantalla en mobile.
            style={{ left: `${Math.max(tableArrows.left, 22)}px`, top: "50%", transform: "translate(-50%, -50%)" }}
            className="fixed z-40 w-10 h-10 flex items-center justify-center rounded-full bg-white shadow-xl ring-1 ring-slate-200 text-slate-700 hover:bg-slate-50 hover:scale-110 transition-all"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" /></svg>
          </button>
        )}
        {tableArrows.canRight && (
          <button
            type="button"
            onClick={() => scrollTableBy(1)}
            aria-label="Desplazar la tabla a la derecha"
            // Centrada SOBRE el borde derecho de la tabla (mitad en el margen de afuera).
            style={{ right: `${Math.max(tableArrows.right, 22)}px`, top: "50%", transform: "translate(50%, -50%)" }}
            className="fixed z-40 w-10 h-10 flex items-center justify-center rounded-full bg-white shadow-xl ring-1 ring-slate-200 text-slate-700 hover:bg-slate-50 hover:scale-110 transition-all"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
          </button>
        )}
        </div>

        {/* Paginación */}
        {/* La de la pestaña que se está viendo (web o Mercado Libre) */}
        {listPagination && listPagination.totalPages > 1 && (
          <div className="flex justify-center gap-2 flex-wrap">
            {[...Array(listPagination.totalPages)].map((_, i) => (
              <button
                key={i}
                onClick={() => setListPage(i + 1)}
                className={`w-9 h-9 rounded-lg font-semibold text-sm ${
                  listPage === i + 1
                    ? "bg-blue-600 text-white"
                    : "bg-white border border-slate-200 text-slate-700 hover:border-blue-400"
                }`}
              >
                {i + 1}
              </button>
            ))}
          </div>
        )}
      </div>


      {/* Modal: ¿la hoja impresa lleva los precios? */}
      {printAsk && (
        <PrintPricesModal
          title={printAsk.title}
          onCancel={() => setPrintAsk(null)}
          onChoose={(withPrices) => { printOrders(printAsk.list, withPrices); setPrintAsk(null); }}
        />
      )}

      {/* Modal: ¿actualizar precio del producto en la BD? */}
      {priceUpdateConfirm && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4 backdrop-blur-sm">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-4">
            <h3 className="text-lg font-bold text-slate-900">¿Actualizar precio del producto?</h3>
            <p className="text-sm text-slate-600">
              Cambiaste el precio de <strong>{priceUpdateConfirm.productName}</strong> a{" "}
              <strong>{new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS" }).format(priceUpdateConfirm.newPrice)}</strong>{" "}
              en esta cotización.
            </p>
            <p className="text-sm text-slate-600">
              ¿Querés aplicar este precio también al producto publicado en la tienda?
            </p>
            {/* Selector: qué tipo de precio actualizar */}
            <div className="space-y-2">
              {[
                { value: "minorista", label: "Precio minorista" },
                { value: "mayorista", label: "Precio mayorista" },
                { value: "ambos",    label: "Ambos" },
              ].map((opt) => (
                <label key={opt.value} className="flex items-center gap-3 cursor-pointer">
                  <input
                    type="radio"
                    name="priceTarget"
                    value={opt.value}
                    checked={priceUpdateTarget === opt.value}
                    onChange={() => setPriceUpdateTarget(opt.value)}
                    className="accent-blue-600 w-4 h-4"
                  />
                  <span className="text-sm text-slate-700">{opt.label}</span>
                </label>
              ))}
            </div>
            <div className="flex gap-3 pt-2">
              <button
                onClick={() => setPriceUpdateConfirm(null)}
                className="flex-1 px-4 py-2 rounded-xl text-sm font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700"
              >
                No, solo esta cotización
              </button>
              <button
                onClick={handleUpdateProductPrice}
                disabled={updatingProductPrice}
                className="flex-1 px-4 py-2 rounded-xl text-sm font-bold bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-60"
              >
                {updatingProductPrice ? "Actualizando..." : "Sí, actualizar"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══ Cartel: cuenta creada para el cliente ══ */}
      {cuentaCreadaModal && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6">
            <h3 className="font-bold text-slate-800 text-lg mb-1">Cuenta creada ✅</h3>
            <p className="text-sm text-slate-500 mb-4">
              Pasale estos datos al cliente para que entre a ver su cotización. Esta contraseña no se muestra
              de nuevo ni se manda por mail.
            </p>
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2 mb-4">
              <div>
                <p className="text-[11px] uppercase tracking-wide text-slate-400 font-semibold">Email</p>
                <p className="text-sm font-mono text-slate-800 break-all">{cuentaCreadaModal.email}</p>
              </div>
              <div>
                <p className="text-[11px] uppercase tracking-wide text-slate-400 font-semibold">Contraseña</p>
                <p className="text-lg font-mono font-bold text-slate-900">{cuentaCreadaModal.password || "(se la elige el cliente por mail)"}</p>
              </div>
            </div>
            <div className="flex gap-2">
              {cuentaCreadaModal.password && (
                <button
                  onClick={() => {
                    navigator.clipboard?.writeText(`Entrá a igwtstore.com.ar con: ${cuentaCreadaModal.email} / ${cuentaCreadaModal.password}`);
                    toast.success("Copiado");
                  }}
                  className="flex-1 px-4 py-2.5 rounded-xl bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 transition-colors"
                >
                  📋 Copiar para WhatsApp
                </button>
              )}
              <button
                onClick={() => setCuentaCreadaModal(null)}
                className="px-4 py-2.5 rounded-xl border border-slate-300 text-sm text-slate-600 hover:bg-slate-50 transition-colors"
              >
                Listo
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══ Modal: Nueva Venta Manual ══ */}
      {manualModal && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl my-8">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
              <h2 className="font-bold text-slate-800 text-lg">{esCotizacionManual ? "Nueva cotización" : "Nueva venta manual"}</h2>
              {/* Antes: onClick={() => setManualModal(false)} — cerraba sin avisar y dejaba datos viejos cargados */}
              <button onClick={closeManualModal} className="text-slate-400 hover:text-slate-600 text-xl leading-none">✕</button>
            </div>
            <form onSubmit={handleSaveManual} className="px-6 py-5 space-y-5">
              {/* Venta o cotización: cambia qué se guarda (una venta hecha vs. un presupuesto que el
                  cliente puede ver y pagar después desde su cuenta) */}
              <div className="flex rounded-xl border border-slate-200 overflow-hidden text-sm font-semibold">
                {[
                  { id: "SALE",  label: "🧾 Venta",      hint: "Ya cobrada o por cobrar" },
                  { id: "QUOTE", label: "📋 Cotización", hint: "El cliente la paga después" },
                ].map((k) => (
                  <button
                    key={k.id}
                    type="button"
                    onClick={() => setManualKind(k.id)}
                    className={`flex-1 py-2.5 px-2 transition-colors ${
                      manualKind === k.id ? "bg-slate-800 text-white" : "bg-white text-slate-500 hover:bg-slate-50"
                    }`}
                  >
                    {k.label}
                    <span className={`block text-[11px] font-normal ${manualKind === k.id ? "text-white/70" : "text-slate-400"}`}>{k.hint}</span>
                  </button>
                ))}
              </div>

              {/* Datos del cliente */}
              <div>
                <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-3">Datos del cliente</p>

                {/* Selector de modo */}
                <div className="flex rounded-xl border border-slate-200 overflow-hidden mb-4 text-xs font-semibold">
                  {[
                    { id: "existing", label: "👤 Cliente existente" },
                    { id: "new",      label: "➕ Cliente nuevo" },
                    { id: "street",   label: "🛒 De la calle" },
                  ].map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => handleCustomerModeChange(m.id)}
                      className={`flex-1 py-2 transition-colors ${
                        customerMode === m.id
                          ? "bg-blue-600 text-white"
                          : "bg-white text-slate-500 hover:bg-slate-50"
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>

                {/* Modo: cliente existente */}
                {customerMode === "existing" && (
                  <div className="space-y-3">
                    {selectedCustomer ? (
                      /* Cliente seleccionado — chip con opción de cambiar */
                      <div className="flex items-center gap-3 bg-blue-50 border border-blue-200 rounded-xl px-4 py-3">
                        <div className="w-8 h-8 rounded-full bg-blue-600 text-white flex items-center justify-center text-sm font-bold flex-shrink-0">
                          {selectedCustomer.name[0].toUpperCase()}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="font-semibold text-slate-800 text-sm truncate">{selectedCustomer.name}</p>
                          <p className="text-xs text-slate-500 truncate">{selectedCustomer.email} · {selectedCustomer.type}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => { setSelectedCustomer(null); setManualForm((p) => ({ ...p, customerId: null, customerName: "", customerEmail: "", customerPhone: "" })); }}
                          className="text-slate-400 hover:text-red-500 text-xs font-medium transition-colors flex-shrink-0"
                        >
                          Cambiar
                        </button>
                      </div>
                    ) : (
                      /* Buscador de clientes */
                      <div className="relative">
                        <input
                          value={customerSearch}
                          onChange={(e) => searchCustomers(e.target.value)}
                          placeholder="Nombre del cliente..."
                          className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                          autoFocus
                        />
                        {searchingCustomers && (
                          <div className="absolute right-3 top-1/2 -translate-y-1/2">
                            <div className="w-4 h-4 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
                          </div>
                        )}
                        {customerResults.length > 0 && (
                          <div className="absolute top-full left-0 right-0 bg-white border border-slate-200 rounded-xl shadow-lg z-20 mt-1 max-h-52 overflow-y-auto">
                            {customerResults.map((c) => (
                              <button
                                key={c.id}
                                type="button"
                                onClick={() => selectExistingCustomer(c)}
                                className="w-full text-left px-4 py-2.5 hover:bg-blue-50 flex items-center gap-3 border-b border-slate-100 last:border-0"
                              >
                                <div className="w-7 h-7 rounded-full bg-slate-200 text-slate-600 flex items-center justify-center text-xs font-bold flex-shrink-0">
                                  {c.name[0].toUpperCase()}
                                </div>
                                <div className="flex-1 min-w-0">
                                  <p className="text-sm font-medium text-slate-800 truncate">{c.name}</p>
                                  <p className="text-xs text-slate-400 truncate">{c.email} · <span className={c.type === "MAYORISTA" ? "text-purple-600" : "text-blue-600"}>{c.type}</span></p>
                                </div>
                              </button>
                            ))}
                          </div>
                        )}
                        {/* 01/12/2026: si la búsqueda falló no es "no se encontraron" (antes se veía eso y se
                            terminaba creando un cliente duplicado o vendiendo como minorista a un mayorista) */}
                        {customerSearch.length >= 2 && !searchingCustomers && customerSearchError && (
                          <LoadErrorRetry
                            compact
                            className="mt-2 text-center"
                            message="No se pudo buscar el cliente (no es que no exista)"
                            onRetry={() => searchCustomers(customerSearch)}
                          />
                        )}
                        {customerSearch.length >= 2 && !searchingCustomers && !customerSearchError && customerResults.length === 0 && (
                          <p className="text-xs text-slate-400 mt-2 text-center">No se encontraron clientes con ese nombre o email.</p>
                        )}
                      </div>
                    )}
                    {/* Tipo se toma del perfil del cliente — no se edita desde acá */}
                  </div>
                )}

                {/* Modo: cliente nuevo */}
                {customerMode === "new" && (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="col-span-2 sm:col-span-1">
                      <label className="block text-xs font-medium text-slate-600 mb-1">Nombre *</label>
                      <input
                        required
                        value={manualForm.customerName}
                        onChange={(e) => setManualForm((p) => ({ ...p, customerName: e.target.value }))}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                        placeholder="Juan García"
                      />
                    </div>
                    <div className="col-span-2 sm:col-span-1">
                      <label className="block text-xs font-medium text-slate-600 mb-1">Email</label>
                      <input
                        type="email"
                        value={manualForm.customerEmail}
                        onChange={(e) => setManualForm((p) => ({ ...p, customerEmail: e.target.value }))}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                        placeholder="juan@ejemplo.com (opcional)"
                      />
                    </div>
                    <div className="col-span-2 sm:col-span-1">
                      <label className="block text-xs font-medium text-slate-600 mb-1">Teléfono</label>
                      <input
                        value={manualForm.customerPhone}
                        onChange={(e) => setManualForm((p) => ({ ...p, customerPhone: e.target.value }))}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                        placeholder="1150395166"
                      />
                    </div>
                    <div className="col-span-2 sm:col-span-1">
                      <label className="block text-xs font-medium text-slate-600 mb-1">Tipo de cliente</label>
                      <select
                        value={manualForm.customerType}
                        onChange={(e) => handleCustomerTypeChange(e.target.value)}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                      >
                        <option value="MINORISTA">Minorista</option>
                        <option value="MAYORISTA">Mayorista</option>
                      </select>
                    </div>
                  </div>
                )}

                {/* Modo: cliente de la calle */}
                {customerMode === "street" && (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="col-span-2 sm:col-span-1">
                      <label className="block text-xs font-medium text-slate-600 mb-1">Nombre (opcional)</label>
                      <input
                        value={manualForm.customerName}
                        onChange={(e) => setManualForm((p) => ({ ...p, customerName: e.target.value }))}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                        placeholder="Cliente de mostrador"
                      />
                    </div>
                    <div className="col-span-2 sm:col-span-1">
                      <label className="block text-xs font-medium text-slate-600 mb-1">Teléfono (opcional)</label>
                      <input
                        value={manualForm.customerPhone}
                        onChange={(e) => setManualForm((p) => ({ ...p, customerPhone: e.target.value }))}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                        placeholder="1150395166"
                      />
                    </div>
                    <div className="col-span-2 sm:col-span-1">
                      <label className="block text-xs font-medium text-slate-600 mb-1">Tipo de cliente</label>
                      <select
                        value={manualForm.customerType}
                        onChange={(e) => handleCustomerTypeChange(e.target.value)}
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                      >
                        <option value="MINORISTA">Minorista</option>
                        <option value="MAYORISTA">Mayorista</option>
                      </select>
                    </div>
                  </div>
                )}
              </div>

              {/* Productos */}
              <div>
                <div className="flex items-center justify-between mb-3">
                  <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Productos</p>
                  {/* "+ Agregar línea" movido abajo de la última línea (pedido del cliente: con
                      varias líneas era tedioso volver a subir hasta acá). Antes:
                  <button type="button" onClick={addManualItem} className="text-xs text-blue-600 hover:text-blue-800 font-medium">
                    + Agregar línea
                  </button> */}
                </div>
                {/* Catálogo del buscador (01/12/2026): si no se pudo leer, se avisa (antes el buscador
                    quedaba vacío o con la lista vieja, sin aviso). Mientras se relee se usa la anterior. */}
                {/* 01/12/2026: el buscador se habilita recién con el catálogo leído ("ok"). Antes, mientras se
                    releía (o si había fallado) se buscaba en la lista anterior: la línea quedaba con el precio y
                    el costo viejos y, al terminar bien la lectura, la venta se guardaba igual con esos valores. */}
                {catalogStatus === "error" && (
                  <LoadErrorRetry
                    compact
                    className="mb-2"
                    // Antes: "No se pudo actualizar el catálogo: los precios que se autocompletan pueden estar viejos"
                    message={allProducts.length > 0
                      ? "No se pudo actualizar el catálogo: el buscador queda apagado hasta que cargue (los precios estarían viejos)"
                      : "No se pudo cargar el catálogo de productos"}
                    onRetry={loadAllProducts}
                  />
                )}
                {/* Antes: catalogStatus === "loading" && allProducts.length === 0 → "Cargando catálogo de productos…" */}
                {catalogStatus === "loading" && (
                  <p className="text-xs text-slate-400 mb-2">{allProducts.length === 0 ? "Cargando catálogo de productos…" : "Actualizando catálogo…"}</p>
                )}
                <div className="space-y-2">
                  {manualForm.items.map((item, idx) => {
                    // Antes: .filter(...).slice(0, 6) sin ordenar — las sugerencias salían en el
                    // orden de carga (más nuevo primero) y buscando "a" aparecían "CABLE..." antes
                    // que "ADAPTADOR...". Ahora: primero los que EMPIEZAN con lo tipeado, después
                    // el resto alfabético (insensible a mayúsculas y tildes).
                    // Sin slice: se muestran TODAS las coincidencias (la lista scrollea).
                    const normName = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                    const term = normName(productSearch[idx] || "");
                    // Por palabras: todas tienen que estar en el nombre, en cualquier orden
                    // ("cable iphone" → "CABLE USB A IPHONE..."). Antes: frase entera pegada.
                    const words = term.split(/\s+/).filter(Boolean);
                    const filtered = (allProducts || []).filter((p) =>
                      words.length > 0
                        ? words.every((w) => normName(p.name).includes(w)) ||
                          (p.sku && normName(p.sku).includes(term))
                        : false
                    ).sort((a, b) => {
                      const aStarts = normName(a.name).startsWith(term) ? 0 : 1;
                      const bStarts = normName(b.name).startsWith(term) ? 0 : 1;
                      if (aStarts !== bStarts) return aStarts - bStarts;
                      return normName(a.name).localeCompare(normName(b.name));
                    });

                    return (
                      <div key={idx} className="bg-slate-50 rounded-xl p-3 space-y-2">
                        {/* Toggle: alterna esta línea entre "producto del catálogo" y "producto libre".
                            El producto libre sirve para algo puntual que se consigue pero no se trabaja
                            y no se quiere registrar en el catálogo. */}
                        <div className="flex justify-end -mb-1">
                          <button
                            type="button"
                            onClick={() => toggleCustomItem(idx)}
                            className="text-[11px] font-medium text-blue-600 hover:text-blue-800"
                          >
                            {item.isCustom ? "↩ Elegir del catálogo" : "✎ Producto libre (no está en mi catálogo)"}
                          </button>
                        </div>

                        {item.isCustom ? (
                          /* Modo producto libre: nombre escrito a mano, sin búsqueda ni variantes */
                          <div>
                            <input
                              value={item.productName}
                              onChange={(e) => setManualItem(idx, "productName", e.target.value)}
                              placeholder="Nombre del producto (ej: Cargador USB-C 65W)"
                              className="w-full px-3 py-2 border border-amber-300 bg-amber-50 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                            />
                            <p className="text-[11px] text-amber-600 mt-1">
                              Producto puntual: se anota en la venta pero no se registra en tu catálogo ni afecta el stock.
                            </p>
                            {/* Foto opcional del producto libre: se sube al elegirla y queda en el pedido */}
                            <div className="mt-2 flex items-center gap-2">
                              {item.productImage ? (
                                <>
                                  <img src={item.productImage} alt="" className="w-12 h-12 rounded-lg object-cover border border-amber-200 bg-white" />
                                  <button
                                    type="button"
                                    onClick={() => setManualItem(idx, "productImage", "")}
                                    className="text-xs text-red-600 hover:underline"
                                  >
                                    Quitar foto
                                  </button>
                                </>
                              ) : (
                                <label className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-300 bg-white text-xs font-semibold text-amber-700 hover:bg-amber-50 cursor-pointer ${uploadingImg[idx] ? "opacity-60 pointer-events-none" : ""}`}>
                                  <span className="material-symbols-outlined" style={{ fontSize: 16 }}>add_a_photo</span>
                                  {uploadingImg[idx] ? "Subiendo..." : "Agregar foto (opcional)"}
                                  <input
                                    type="file"
                                    accept="image/*"
                                    className="hidden"
                                    onChange={async (e) => {
                                      const file = e.target.files?.[0];
                                      e.target.value = "";
                                      if (!file) return;
                                      if (file.size > 5 * 1024 * 1024) { toast.error("La foto supera los 5 MB"); return; }
                                      setUploadingImg((p) => ({ ...p, [idx]: true }));
                                      try {
                                        const r = await ordersApi.uploadManualImage(file);
                                        setManualItem(idx, "productImage", r.data.url);
                                      } catch (err) {
                                        toast.error(err.response?.data?.error || "No se pudo subir la foto");
                                      } finally {
                                        setUploadingImg((p) => ({ ...p, [idx]: false }));
                                      }
                                    }}
                                  />
                                </label>
                              )}
                            </div>
                          </div>
                        ) : (
                        /* Buscador de producto */
                        <div className="relative">
                          <input
                            value={item.productName || productSearch[idx] || ""}
                            onChange={(e) => {
                              setProductSearch((p) => ({ ...p, [idx]: e.target.value }));
                              setManualItem(idx, "productId", "");
                              setManualItem(idx, "productName", "");
                              // Al deseleccionar el producto también se limpian la variante y el costo
                              setManualItem(idx, "variantId", "");
                              setManualItem(idx, "variantLabel", "");
                              setManualItem(idx, "cost", "");
                            }}
                            // Solo con el catálogo al día (ver el aviso de arriba). Antes: siempre habilitado
                            disabled={catalogStatus !== "ok"}
                            placeholder={catalogStatus === "ok" ? "Buscar producto por nombre o SKU..." : catalogStatus === "error" ? "Catálogo sin cargar: tocá Reintentar" : "Actualizando catálogo…"}
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-100 disabled:cursor-not-allowed"
                          />
                          {/* Antes: filtered.length > 0 && !item.productId */}
                          {catalogStatus === "ok" && filtered.length > 0 && !item.productId && (
                            /* max-h-48 → max-h-64 → max-h-80: las sugerencias incluyen foto y ya no
                               están limitadas a 6, así que conviene mostrar más antes de scrollear */
                            <div className="absolute top-full left-0 right-0 bg-white border border-slate-200 rounded-xl shadow-lg z-10 mt-1 max-h-80 overflow-y-auto">
                              {/* Contador: deja claro que la lista scrollea y cuántas coincidencias hay */}
                              <div className="sticky top-0 bg-slate-50 border-b border-slate-200 px-3 py-1 text-[11px] text-slate-500">
                                {filtered.length} {filtered.length === 1 ? "resultado" : "resultados"}
                              </div>
                              {filtered.map((p) => {
                                // Muestra el precio que corresponde al tipo de cliente seleccionado (y el de campaña, si hay)
                                const { listPrice: displayList, offerPrice: displayOffer } = linePrices(p, null, manualForm.customerType);
                                const isMayorista = manualForm.customerType === "MAYORISTA";
                                return (
                                  <button
                                    key={p.id}
                                    type="button"
                                    onClick={() => selectProduct(idx, p)}
                                    className="w-full text-left px-3 py-2 text-sm hover:bg-blue-50 flex justify-between items-center gap-2"
                                  >
                                    {/* Foto + nombre: la miniatura ayuda a identificar el producto de un vistazo */}
                                    <span className="flex items-center gap-2 min-w-0">
                                      {p.images?.[0] ? (
                                        <img
                                          src={getImageUrl(p.images[0])}
                                          alt=""
                                          className="w-9 h-9 rounded-lg object-cover border border-slate-200 flex-shrink-0"
                                        />
                                      ) : (
                                        <span className="w-9 h-9 rounded-lg bg-slate-100 flex items-center justify-center text-base flex-shrink-0">📦</span>
                                      )}
                                      <span className="font-medium text-slate-700 truncate">{p.name}</span>
                                    </span>
                                    <span className="text-slate-500 text-xs shrink-0 flex items-center gap-1">
                                      {/* Muestra etiqueta del tipo de precio para que quede claro */}
                                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${isMayorista ? "bg-purple-100 text-purple-700" : "bg-blue-100 text-blue-700"}`}>
                                        {isMayorista ? "May." : "Min."}
                                      </span>
                                      {/* En la moneda del producto (antes: siempre "$", aunque fuera en dólares) */}
                                      {displayOffer != null
                                        ? <><s className="text-slate-400">{formatPriceWithCurrency(displayList, p.currency || "ARS")}</s> <span className="text-emerald-700 font-semibold">{formatPriceWithCurrency(displayOffer, p.currency || "ARS")}</span></>
                                        : formatPriceWithCurrency(displayList, p.currency || "ARS")}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                        )}

                        {/* Selector de variante — solo si el producto elegido tiene variantes activas */}
                        {item.productId && (() => {
                          const prod = allProducts.find((p) => p.id === item.productId);
                          const variants = variantOptionsCache[item.productId];
                          if (variants === null) {
                            return <p className="text-xs text-slate-400">Cargando variantes...</p>;
                          }
                          // Falló la carga (no es "sin variantes"): avisar y dejar reintentar ahí mismo
                          if (variants === "error") {
                            return (
                              <p className="text-xs text-red-600">
                                No se pudieron cargar las variantes de este producto.{" "}
                                <button type="button" onClick={() => loadProductVariants(item.productId, item.productName)} className="font-semibold underline">Reintentar</button>
                              </p>
                            );
                          }
                          if (!Array.isArray(variants) || variants.length === 0) return null;
                          return (
                            <div>
                              <label className="block text-xs text-slate-500 mb-1">
                                Variante * <span className="text-amber-600 font-semibold">(el stock se descuenta de la variante)</span>
                              </label>
                              <select
                                value={item.variantId || ""}
                                onChange={(e) => {
                                  const v = variants.find((vv) => vv.id === parseInt(e.target.value));
                                  selectManualVariant(idx, prod, v || null);
                                }}
                                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                              >
                                <option value="">— Seleccionar variante —</option>
                                {variants.map((v) => {
                                  const combo = Array.isArray(v.combination) ? v.combination : [];
                                  const label = combo.map((c) => `${c.name}: ${c.value}`).join(" / ");
                                  return (
                                    <option key={v.id} value={v.id} disabled={!v.stockUnlimited && v.stock <= 0}>
                                      {label} (stock: {v.stockUnlimited ? "∞" : v.stock}){!v.stockUnlimited && v.stock <= 0 ? " — sin stock" : ""}
                                    </option>
                                  );
                                })}
                              </select>
                            </div>
                          );
                        })()}

                        {/* En el celular: dos columnas (Costo | Precio, Descuento | Cantidad). Antes era una
                            sola fila con anchos fijos y el precio quedaba en una cajita donde no se leía lo
                            que se escribía. Desde sm (640px) vuelve a ser la fila de siempre.
                            text-base en el celular: con menos de 16px el iPhone hace zoom al tocar el campo. */}
                        <div className="grid grid-cols-2 gap-2 sm:flex">
                          {/* Costo: autocompletado con el costo real del producto/variante, editable.
                              Si difiere del de la base, al registrar se pregunta si actualizarlo. */}
                          {/* En rojo si el costo supera el precio con el descuento de la línea (26/11/2026, ver utils/costCheck.js) */}
                          {(() => {
                            const d = Math.min(100, Math.max(0, parseFloat(item.desc) || 0));
                            const hit = costoSobrePrecio(item.cost, (parseFloat(item.price) || 0) * (1 - d / 100));
                            return (
                              <div className="sm:w-28">
                                <label className="block text-xs text-slate-500 mb-1">Costo</label>
                                <input
                                  type="number"
                                  inputMode="decimal"
                                  min="0"
                                  step="0.01"
                                  value={item.cost}
                                  onChange={(e) => setManualItem(idx, "cost", e.target.value)}
                                  className={`w-full px-3 py-2 border rounded-lg text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${hit ? "border-red-400 bg-red-50 text-red-700 font-semibold" : "border-slate-300"}`}
                                  placeholder="—"
                                />
                                {hit && (
                                  <p className="mt-1 text-[11px] font-semibold leading-tight text-red-600">
                                    ⚠ Mayor que el precio{hit.ceroDeMas ? " ¿un cero de más?" : ""}
                                  </p>
                                )}
                              </div>
                            );
                          })()}
                          <div className="sm:flex-1">
                            <label className="block text-xs text-slate-500 mb-1">Precio unitario *</label>
                            <input
                              required
                              type="number"
                              inputMode="decimal"
                              min="0"
                              step="0.01"
                              value={item.price}
                              onChange={(e) => setManualItem(idx, "price", e.target.value)}
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                              placeholder="0.00"
                            />
                            {/* Producto en campaña (u oferta cargada a mano): la línea arranca con ese precio; la
                                casilla destildada vuelve al de lista. Editar el precio a mano no toca la casilla. */}
                            {item.productId && item.offerPrice != null && (() => {
                              const offerName = activeOfferName(allProducts.find((p) => p.id === item.productId), manualForm.customerType === "MAYORISTA");
                              return (
                                <label className="flex items-start gap-1.5 mt-1.5 text-[11px] leading-tight text-emerald-700 cursor-pointer">
                                  <input
                                    type="checkbox"
                                    checked={item.useOffer !== false}
                                    onChange={(e) => patchManualItem(idx, { useOffer: e.target.checked, price: e.target.checked ? item.offerPrice : item.listPrice })}
                                    className="mt-0.5 accent-emerald-600"
                                  />
                                  <span>
                                    {offerName ? `Precio de campaña ${offerName}` : "Precio de oferta"}: {formatPriceWithCurrency(item.offerPrice, manualItemCurrency(item))}
                                    <span className="text-slate-400"> (lista {formatPriceWithCurrency(item.listPrice, manualItemCurrency(item))})</span>
                                  </span>
                                </label>
                              );
                            })()}
                          </div>
                          <div className="sm:w-24">
                            {/* Descuento de ESTE producto: baja el precio unitario de la línea. El
                                precio de lista se guarda igual, para mostrarlo tachado. Resaltado en
                                verde para que no se confunda con los otros campos de la fila. */}
                            <label className="block text-xs font-bold text-emerald-700 mb-1">🏷 Descuento</label>
                            <div className="relative">
                              <input
                                type="number"
                                inputMode="decimal"
                                min="0"
                                max="100"
                                step="1"
                                value={item.desc}
                                onChange={(e) => setManualItem(idx, "desc", e.target.value)}
                                className={`w-full pl-2 pr-6 py-2 rounded-lg text-base sm:text-sm border-2 focus:outline-none focus:ring-2 focus:ring-emerald-500 transition-colors ${
                                  parseFloat(item.desc) > 0
                                    ? "border-emerald-500 bg-emerald-50 text-emerald-800 font-bold"
                                    : "border-emerald-200 bg-emerald-50/40"
                                }`}
                                placeholder="0"
                              />
                              <span className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-emerald-600 pointer-events-none">%</span>
                            </div>
                          </div>
                          <div className="sm:w-24">
                            <label className="block text-xs text-slate-500 mb-1">Cantidad *</label>
                            <input
                              required
                              type="number"
                              inputMode="numeric"
                              min="1"
                              value={item.quantity}
                              onChange={(e) => setManualItem(idx, "quantity", e.target.value)}
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                            />
                          </div>
                          {/* En el celular va en su propio renglón, a la derecha, con texto */}
                          <div className="col-span-2 flex justify-end sm:col-span-1 sm:items-end sm:pb-0.5">
                            <button
                              type="button"
                              onClick={() => removeManualItem(idx)}
                              disabled={manualForm.items.length === 1}
                              className="px-3 py-1 sm:py-2 text-slate-400 hover:text-red-500 disabled:opacity-30 transition-colors text-sm"
                            >
                              ✕<span className="sm:hidden ml-1">Quitar línea</span>
                            </button>
                          </div>
                        </div>
                        {/* Antes: item.productId && ... — ahora también muestra el subtotal de los productos libres */}
                        {(item.productId || item.isCustom) && item.price && item.quantity && (
                          <p className="text-xs text-slate-500 text-right">
                            {parseFloat(item.desc) > 0 && (
                              <span className="text-emerald-600 font-semibold mr-2">
                                {formatPriceWithCurrency(precioConDesc(item), manualItemCurrency(item))} c/u
                                <span className="text-slate-400 line-through ml-1 font-normal">{formatPriceWithCurrency(parseFloat(item.price), manualItemCurrency(item))}</span>
                              </span>
                            )}
                            Subtotal: {formatPriceWithCurrency(precioConDesc(item) * parseInt(item.quantity), manualItemCurrency(item))}
                          </p>
                        )}
                      </div>
                    );
                  })}
                  {/* "+ Agregar línea" al final: queda siempre debajo del último producto cargado */}
                  <button
                    type="button"
                    onClick={addManualItem}
                    className="w-full py-2 border-2 border-dashed border-slate-300 rounded-xl text-xs text-blue-600 hover:text-blue-800 hover:border-blue-400 font-medium transition-colors"
                  >
                    + Agregar línea
                  </button>
                </div>
              </div>

              {/* Cliente nuevo con email: ofrecer crearle la cuenta para que la vea online */}
              {esCotizacionManual && !manualForm.customerId && customerMode === "new" && manualForm.customerEmail.trim() && (
                <label className="flex items-start gap-2 text-xs bg-blue-50 border border-blue-200 text-blue-900 rounded-lg px-3 py-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={manualForm.crearCuenta}
                    onChange={(e) => setManualForm((p) => ({ ...p, crearCuenta: e.target.checked }))}
                    className="mt-0.5"
                  />
                  <span>
                    Crearle la cuenta para que pueda ver, modificar y pagar la cotización online. Si ese email ya
                    tiene cuenta, se vincula a la suya.
                  </span>
                </label>
              )}

              {/* Contraseña de esa cuenta: la elige el vendedor y se la pasa al cliente. No se manda
                  por mail (viajaría en texto plano). Si se deja vacía, al cliente le llega un link
                  para que la elija él. */}
              {esCotizacionManual && !manualForm.customerId && customerMode === "new" &&
                manualForm.customerEmail.trim() && manualForm.crearCuenta && (
                <div className="flex items-end gap-2">
                  <div className="flex-1">
                    <label className="block text-xs font-medium text-slate-600 mb-1">
                      Contraseña para el cliente <span className="text-slate-400 font-normal">— se la pasás vos, no se manda por mail</span>
                    </label>
                    <input
                      value={manualForm.cuentaPassword}
                      onChange={(e) => setManualForm((p) => ({ ...p, cuentaPassword: e.target.value }))}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                      placeholder="Mínimo 6 caracteres (vacío = se la elige el cliente por mail)"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setManualForm((p) => ({ ...p, cuentaPassword: sugerirPassword() }))}
                    className="px-3 py-2 rounded-lg border border-slate-300 text-slate-600 text-xs font-semibold hover:bg-slate-50 transition-colors whitespace-nowrap"
                    title="Generar otra contraseña"
                  >
                    🎲 Otra
                  </button>
                </div>
              )}

              {/* Cotización sin cuenta posible: el cliente no la va a poder ver online */}
              {esCotizacionManual && !manualForm.customerId &&
                (customerMode === "street" || !manualForm.customerEmail.trim() || !manualForm.crearCuenta) && (
                <p className="text-xs bg-amber-50 border border-amber-200 text-amber-800 rounded-lg px-3 py-2">
                  Así como está, esta cotización no va a quedar vinculada a ninguna cuenta y el cliente no la va a ver
                  en la web. Se la podés pasar con el botón 🖨 de la lista de pedidos (imprimir o guardar como PDF).
                </p>
              )}

              {/* Método de pago, estado y canal de venta */}
              <div className="grid grid-cols-2 gap-3">
                {/* En una cotización no se eligen: el método es COTIZACION y nace aprobada para que
                    el cliente pueda pagarla. Por eso los dos selectores solo se muestran en ventas. */}
                {!esCotizacionManual && (
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Método de pago</label>
                  <select
                    value={manualForm.paymentMethod}
                    onChange={(e) => setManualForm((p) => ({ ...p, paymentMethod: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  >
                    <option value="EFECTIVO">Efectivo</option>
                    <option value="TRANSFERENCIA">Transferencia</option>
                    <option value="MERCADOPAGO">MercadoPago</option>
                  </select>
                </div>
                )}
                {!esCotizacionManual && (
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Estado</label>
                  <select
                    value={manualForm.status}
                    onChange={(e) => setManualForm((p) => ({ ...p, status: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  >
                    <option value="APPROVED">Abonada ✅</option>
                    <option value="PENDING">Pendiente ⏳</option>
                  </select>
                </div>
                )}
                {/* Antes: siempre a todo lo ancho. En una venta comparte el renglón con la fecha (14/12/2026). */}
                <div className={esCotizacionManual ? "col-span-2" : ""}>
                  {/* Canal de venta: indica por dónde llegó el cliente. Solo editable en ventas manuales;
                      las órdenes web se marcan automáticamente como "WEB" en el backend. */}
                  <label className="block text-xs font-medium text-slate-600 mb-1">Canal de venta</label>
                  <select
                    value={manualForm.salesChannel}
                    onChange={(e) => setManualForm((p) => ({ ...p, salesChannel: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  >
                    <option value="MOSTRADOR">🏪 Mostrador</option>
                    <option value="WHATSAPP">💬 WhatsApp</option>
                    <option value="INSTAGRAM">📸 Instagram</option>
                    <option value="TELEFONO">📞 Teléfono</option>
                    <option value="MERCADOLIBRE">🤝 Mercado Libre</option>
                    <option value="OTRO">📋 Otro</option>
                  </select>
                </div>
                {/* Fecha de la venta (14/12/2026, el dueño: "agregame el campo de fecha"): para cargar una venta de otro
                    día. Con esa fecha la cuenta el Dashboard. No deja elegir un día que todavía no llegó. */}
                {!esCotizacionManual && (
                <div>
                  {/* Antes: solo el día. Con la hora al lado ("falta la hora", 14/12/2026). */}
                  <label className="block text-xs font-medium text-slate-600 mb-1">Fecha y hora</label>
                  <div className="flex gap-2">
                    <input
                      type="date"
                      value={manualForm.saleDate || localDay()}
                      max={localDay()}
                      onChange={(e) => setManualForm((p) => ({ ...p, saleDate: e.target.value }))}
                      aria-label="Fecha de la venta"
                      className="min-w-0 flex-1 px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                    <input
                      type="time"
                      value={manualForm.saleTime || localTime(new Date())}
                      onChange={(e) => setManualForm((p) => ({ ...p, saleTime: e.target.value }))}
                      aria-label="Hora de la venta"
                      className="w-[7.5rem] shrink-0 px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                </div>
                )}
                <div className="col-span-2">
                  {/* Ojo: en una cotización este campo (adminNotes) SÍ lo ve el cliente, aparece como
                      "Nota del vendedor" en su cotización. En una venta es una nota interna. */}
                  <label className="block text-xs font-medium text-slate-600 mb-1">
                    {esCotizacionManual ? "Nota para el cliente" : "Notas internas"}
                  </label>
                  <input
                    value={manualForm.notes}
                    onChange={(e) => setManualForm((p) => ({ ...p, notes: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder={esCotizacionManual ? "La va a ver el cliente en su cotización..." : "Observaciones opcionales..."}
                  />
                </div>
              </div>

              {/* Descuento sobre toda la venta */}
              <div className="flex items-end gap-2">
                <div className="w-40">
                  <label className="block text-xs font-bold text-emerald-700 mb-1">🏷 Descuento general</label>
                  <select
                    value={manualForm.manualDiscountType}
                    onChange={(e) => setManualForm((p) => ({ ...p, manualDiscountType: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  >
                    <option value="PERCENTAGE">Porcentaje (%)</option>
                    <option value="FIXED">Monto fijo ($)</option>
                  </select>
                </div>
                <div className="w-32">
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={manualForm.manualDiscountValue}
                    onChange={(e) => setManualForm((p) => ({ ...p, manualDiscountValue: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder={manualForm.manualDiscountType === "PERCENTAGE" ? "0 %" : "$ 0"}
                  />
                </div>
                <p className="text-xs text-slate-400 pb-2.5">
                  Se aplica sobre el subtotal, además del descuento de cada producto.
                </p>
              </div>

              {/* IVA, como en el checkout: solo para mayoristas (sus precios son sin IVA; los minoristas
                  ya lo tienen incluido). Para un minorista no se muestra. */}
              {manualForm.customerType === "MAYORISTA" && (
                <label className="flex items-start gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={!!manualForm.wantsInvoice}
                    onChange={(e) => setManualForm((p) => ({ ...p, wantsInvoice: e.target.checked }))}
                    className="mt-0.5 w-4 h-4 accent-blue-600"
                  />
                  <span className="text-sm">
                    <span className="font-bold text-slate-800">🧾 Agregar IVA (factura)</span>
                    <span className="block text-xs text-slate-400">
                      Como en el checkout: se suma el IVA de cada producto (21% o 10,5%) sobre el precio ya descontado.
                    </span>
                  </span>
                </label>
              )}

              {/* Promo por monto (Black Friday): para los clientes de WhatsApp, que no pasan por el checkout.
                  Solo aparece si hay una promo vigente para este tipo de cliente. */}
              {/* 01/12/2026: si no se pudieron leer las promos se avisa (antes la casilla no aparecía, como si
                  no hubiera promo). Si había unas leídas antes, la casilla sigue con esas. */}
              {promosError && (
                <LoadErrorRetry compact message="No se pudieron leer las promos vigentes" onRetry={reloadPromos} />
              )}
              {!promosError && promosLoading && !manualPromo.available && (
                <p className="text-xs text-slate-400">Buscando promos vigentes…</p>
              )}
              {manualPromo.available && (
                <label className="flex items-start gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={!!manualForm.applyPromo}
                    onChange={(e) => setManualForm((p) => ({ ...p, applyPromo: e.target.checked }))}
                    className="mt-0.5 w-4 h-4 accent-emerald-600"
                  />
                  <span className="text-sm">
                    <span className="font-bold text-slate-800">
                      🎉 Aplicar promo {manualPromo.promo?.name || manualPromo.next?.promo?.name}
                    </span>
                    <span className="block text-xs text-slate-400">
                      {manualPromo.percent > 0
                        ? `Esta venta llega al ${manualPromo.percent}% (−${formatPrice(manualPromo.discount)}).`
                        : `Todavía no llega al mínimo: faltan ${formatPrice(manualPromo.next?.missing || 0)} para el ${manualPromo.next?.percent}%.`}
                      {manualPromo.percent > 0 && manualPromo.next && ` Con ${formatPrice(manualPromo.next.missing)} más llega al ${manualPromo.next.percent}%.`}
                      {" "}Se calcula sobre los productos en pesos, sin envío.
                    </span>
                  </span>
                </label>
              )}

              {/* Total y acciones */}
              <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                <div className="text-sm font-bold text-slate-800">
                  {/* Antes: (manualDescGeneral > 0 || manualDescLineas > 0) y el descuento sin la promo */}
                  {(manualDescGeneral > 0 || manualDescLineas > 0 || manualPromoDesc > 0) && (
                    <span className="block text-xs font-normal text-slate-500">
                      Subtotal: {formatPrice(manualSubtotalLista)} · Descuento:{" "}
                      <span className="text-emerald-600 font-semibold">−{formatPrice(manualDescLineas + manualPromoDesc + manualDescGeneral)}</span>
                      {manualDescLineas > 0 && manualDescGeneral > 0 && (
                        <span className="text-slate-400"> ({formatPrice(manualDescLineas)} en productos + {formatPrice(manualDescGeneral)} general)</span>
                      )}
                      {manualPromoDesc > 0 && (
                        <span className="text-slate-400"> · {manualPromo.promo?.name} {manualPromo.percent}%: −{formatPrice(manualPromoDesc)}</span>
                      )}
                    </span>
                  )}
                  {/* Con dólares: su subtotal y descuento aparte, nunca sumados a los pesos */}
                  {manualHasUsd && (manualUsd.desc > 0 || manualDescGeneralUsd > 0) && (
                    <span className="block text-xs font-normal text-slate-500">
                      En dólares: subtotal {formatPriceWithCurrency(manualUsd.lista, "USD")} · Descuento:{" "}
                      <span className="text-emerald-600 font-semibold">−{formatPriceWithCurrency(manualUsd.desc + manualDescGeneralUsd, "USD")}</span>
                    </span>
                  )}
                  {manualConIva && (manualIvaArs > 0 || manualIvaUsd > 0) && (
                    <span className="block text-xs font-normal text-slate-500">
                      IVA: <span className="font-semibold text-slate-700">+{formatPrice(manualIvaArs)}</span>
                      {manualIvaUsd > 0 && <span className="font-semibold text-slate-700"> / +{formatPriceWithCurrency(manualIvaUsd, "USD")}</span>}
                    </span>
                  )}
                  Total{manualConIva ? " con IVA" : ""}:{" "}
                  <span className="text-blue-600 text-base">
                    {(!manualHasUsd || manualSubtotalLista > 0) && formatPrice(manualTotal + manualIvaArs)}
                    {manualHasUsd && manualSubtotalLista > 0 && " + "}
                    {manualHasUsd && formatPriceWithCurrency(manualTotalUsd + manualIvaUsd, "USD")}
                  </span>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    // Antes: onClick={() => setManualModal(false)} — cerraba sin avisar y dejaba datos viejos cargados
                    onClick={closeManualModal}
                    className="px-5 py-2.5 rounded-xl border border-slate-300 text-sm text-slate-600 hover:bg-slate-50 transition-colors"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={savingManual}
                    className="px-5 py-2.5 rounded-xl bg-emerald-600 text-white text-sm font-medium hover:bg-emerald-700 transition-colors disabled:opacity-50"
                  >
                    {savingManual ? "Guardando..." : esCotizacionManual ? "Crear cotización" : "Registrar venta"}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </AdminLayout>
  );
}
