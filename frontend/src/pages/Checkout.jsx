import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import Navbar from "../components/Navbar";
import Footer from "../components/Footer";
import { useCart } from "../context/CartContext";
import { useCustomerAuth } from "../context/CustomerAuthContext";
import { ordersApi, paymentsApi, couponsApi, shippingApi, getImageUrl } from "../services/api";
import { getSessionId } from "../services/tracking";
import { pixelInitiateCheckout, getMetaCookies } from "../services/metaPixel";
import { useSiteConfig } from "../context/SiteConfigContext";
import toast from "react-hot-toast";
import { formatPrice as formatPriceWithCurrency } from "../utils/formatPrice";
// Fotos de producto al tamaño justo y con carga diferida (ver components/ProductImage.jsx)
import ProductImage from "../components/ProductImage";
// Descuento por monto (Black Friday): el descuento y el "Sumá $X y llevás 10% off"
// Antes: import { useCartPromos } — ahora con el estado: el checkout las pide de nuevo al entrar y avisa si
// no se pudieron leer (01/12/2026)
import { useCartPromosState } from "../hooks/useCartPromos";
import { cartPromoSummary, promoLinesFromCart } from "../utils/cartPromo";
import CartPromoNotice from "../components/CartPromoNotice";
import { PROVINCES, formatDeliveryDate, motoDeliveryText, shippingAddressLines } from "../utils/shipping";
import { upperKeepingCursor } from "../utils/upperInput";

// Íconos de métodos de pago como SVG inline para no depender de librerías externas
function IconMP() {
  return (
    <svg viewBox="0 0 48 48" className="w-8 h-8" fill="none">
      <circle cx="24" cy="24" r="24" fill="#009EE3" />
      <text x="24" y="30" textAnchor="middle" fill="white" fontSize="16" fontWeight="bold">MP</text>
    </svg>
  );
}
function IconCash() {
  return (
    <svg className="w-8 h-8 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" />
    </svg>
  );
}
function IconTransfer() {
  return (
    <svg className="w-8 h-8 text-indigo-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M8 14v3m4-3v3m4-3v3M3 21h18M3 10h18M3 7l9-4 9 4M4 10h16v11H4V10z" />
    </svg>
  );
}

export default function Checkout() {
  // totalPrice removido: el subtotal ahora siempre se calcula directamente desde items.price
  // Antes: const { items, /* totalPrice, */ clearCart } = useCart();
  // loaded/loadError/reload (01/12/2026): un carrito que no se pudo cargar no se muestra como "vacío"
  const { items, /* totalPrice, */ clearCart, loaded: cartLoaded, loadError: cartLoadError, reload: reloadCart } = useCart();
  const { customer, loadingCustomer } = useCustomerAuth();
  const { mayoristaMinimoCompra } = useSiteConfig();
  const navigate = useNavigate();

  const isMayorista = customer?.type === "MAYORISTA";
  // Items sin stock: bloquea el checkout aunque el cliente entre por URL directa
  const hasOutOfStock = items.some((i) => i.outOfStock);

  // Si el cliente entra a /checkout con items sin stock en su carrito,
  // lo mandamos de vuelta a /carrito (que es donde se ven los items y el aviso)
  useEffect(() => {
    if (items.length === 0) return; // si el carrito está vacío, otro return ya lo maneja
    if (hasOutOfStock) {
      toast.error("Tenés productos sin stock. Eliminalos antes de finalizar la compra.");
      navigate("/carrito");
    }
  }, [hasOutOfStock, items.length, navigate]);

  // Meta Pixel: "empezó a pagar". Una vez por entrada al checkout, cuando el carrito ya cargó.
  const [checkoutTracked, setCheckoutTracked] = useState(false);
  useEffect(() => {
    if (checkoutTracked || items.length === 0) return;
    pixelInitiateCheckout(items);
    setCheckoutTracked(true);
  }, [items, checkoutTracked]);

  const [loading, setLoading] = useState(false);
  // Pedido de Mercado Pago ya creado cuya página de pago no se pudo abrir (MP caído, se cortó la red).
  // Si el cliente vuelve a tocar "Pagar" con la misma compra, se reusa en vez de crear otro pedido.
  // { key: la compra (ítems, datos, envío, cupón), order }
  const pendingMpOrder = useRef(null);
  // Candado contra el doble envío (26/11/2026): salieron dos cotizaciones idénticas (#280 y #281) por un doble
  // clic en "Confirmar". El botón se desactiva con `loading`, pero eso recién se ve en el próximo render: un
  // segundo clic en el mismo instante pasaba igual. El ref cambia en el acto. (El servidor también descarta
  // el repetido: ver createOrder en order.controller.js.)
  const submittingRef = useRef(false);
  // Estado de éxito: null = en progreso, objeto = orden creada exitosamente (para no-MP)
  const [successOrder, setSuccessOrder] = useState(null);
  // SEGURIDAD: se eliminó la posibilidad de que el cliente edite precios.
  // Los precios siempre se calculan server-side en el backend.
  // const [customPrices, setCustomPrices] = useState({});
  // const [editingPriceId, setEditingPriceId] = useState(null);
  // Factura con IVA — solo para mayoristas
  const [wantsInvoice, setWantsInvoice] = useState(false);
  // IVA_RATE eliminado — el IVA ahora se calcula por producto según su campo ivaRate
  // Cupón de descuento aplicado
  const [couponCode, setCouponCode]       = useState("");
  const [couponResult, setCouponResult]   = useState(null); // { discountAmount, coupon }
  const [couponLoading, setCouponLoading] = useState(false);

  // Pre-rellenar con datos del cliente si está logueado
  const [form, setForm] = useState({
    customerName:  customer?.name  || "",
    customerEmail: customer?.email || "",
    customerPhone: customer?.phone || "",
    customerCuit:  customer?.cuit  || "",
    documentType:  customer?.documentType || "DNI",
    customerNote:  "",
  });

  // Método de pago: mayoristas siempre usan COTIZACION; minoristas eligen
  const [paymentMethod, setPaymentMethod] = useState(
    isMayorista ? "COTIZACION" : "MERCADOPAGO"
  );
  // El tipo de cliente ahora se refresca desde el servidor (CustomerAuthContext, 01/12/2026): si cambió con
  // el checkout abierto, el método de pago vuelve al que corresponde al tipo nuevo. Antes el estado quedaba
  // con el del tipo con el que se abrió la página (un ex mayorista podía mandar COTIZACION).
  const prevIsMayorista = useRef(isMayorista);
  useEffect(() => {
    if (prevIsMayorista.current === isMayorista) return;
    prevIsMayorista.current = isMayorista;
    setPaymentMethod(isMayorista ? "COTIZACION" : "MERCADOPAGO");
  }, [isMayorista]);

  // Método de envío: "RETIRO" = retirar en el local, "ENVIO" = acordar por WhatsApp,
  // "CORREO_ARGENTINO" = a domicilio por correo (todo el país), "MOTO" = en el día o al siguiente (CABA y GBA)
  const [shippingMethod, setShippingMethod] = useState("RETIRO");
  const needsAddress = shippingMethod === "CORREO_ARGENTINO" || shippingMethod === "MOTO";

  // Dirección de entrega (correo y moto). La provincia arranca sin elegir: si arrancara en CABA, alguien de
  // Morón que no la toca tendría un CP que no cierra con la provincia.
  const [shippingAddress, setShippingAddress] = useState({
    streetName: "", streetNumber: "", floor: "", apartment: "",
    city: "", provinceCode: "", postalCode: "", references: "", recipientName: "",
  });
  // Cotización de la moto para esa dirección: null = todavía no se puede cotizar (faltan datos).
  // { available: true, zoneName, price, delivery } o { available: false, message }.
  const [motoQuote, setMotoQuote]         = useState(null);
  const [motoQuoteLoading, setMotoQuoteLoading] = useState(false);
  // Se suma 1 para volver a cotizar sin que cambie la dirección (si el precio cambió mientras compraba).
  const [motoQuoteRetry, setMotoQuoteRetry] = useState(0);

  // formatPrice sigue siendo ARS por defecto (subtotal/IVA/envío/total siempre se calculan en pesos);
  // los montos en USD usan formatPriceWithCurrency(monto, "USD") explícitamente donde corresponde.
  const formatPrice = (price) => formatPriceWithCurrency(price, "ARS");

  // cartHasUsd: solo aplica a minoristas — mayoristas siempre pasan por COTIZACION sin importar
  // la moneda de los ítems, así que este gating no les afecta.
  const cartHasUsd  = !isMayorista && items.some((i) => i.currency === "USD");
  // hayUsdEnCarrito: sin filtrar por tipo de cliente. Se usa para el mínimo mayorista, que SÍ le
  // aplica a los mayoristas — por eso no se puede reusar cartHasUsd acá.
  const hayUsdEnCarrito = items.some((i) => i.currency === "USD");
  const subtotalArs = items.filter((i) => (i.currency || "ARS") !== "USD").reduce((s, i) => s + i.price * i.quantity, 0);
  const subtotalUsd = items.filter((i) => i.currency === "USD").reduce((s, i) => s + i.price * i.quantity, 0);

  // Mínimo de compra mayorista: existe solo en pesos, así que se mide contra la parte en pesos y no
  // se exige si hay algún ítem en dólares (mismo criterio que el carrito y que createOrder).
  // Antes se comparaba `subtotal` (suma cruda que mezcla monedas) contra el mínimo en los 3 lugares
  // de abajo: el aviso, el disabled del botón y la validación al enviar.
  // Declarado DESPUÉS de subtotalArs a propósito: son const, leerlo antes tira ReferenceError.
  const exigirMinimo = isMayorista && mayoristaMinimoCompra > 0 && !hayUsdEnCarrito;
  const faltaMinimo  = exigirMinimo && subtotalArs < mayoristaMinimoCompra;

  const subtotal       = items.reduce((s, i) => s + i.price * i.quantity, 0);

  // Descuento por monto (Black Friday): mismo orden que el backend (computeOrderTotals) → primero la
  // promo sobre los pesos, después el cupón sobre lo que quedó. Acá solo se MUESTRA: el total que se
  // cobra lo calcula el servidor al crear el pedido.
  // Antes: cartPromoSummary(useCartPromos(), subtotalArs, ...). Ahora con las líneas (promos de algunos productos).
  // Antes: cartPromoSummary(useCartPromos(), ...) con lo guardado hasta 5 minutos, y si el pedido había
  // fallado, guardado como "no hay promos": el total se mostraba sin el descuento sin ningún aviso. Ahora se
  // piden de nuevo al entrar al checkout (fresh) y, si fallan, se avisa con Reintentar (01/12/2026).
  const { promos, error: promosError, loading: promosLoading, reload: reloadPromos } = useCartPromosState({ fresh: true });
  const promoInfo     = cartPromoSummary(promos, promoLinesFromCart(items), isMayorista ? "MAYORISTA" : "MINORISTA");
  const promoDiscount = promoInfo.discount;
  const despuesPromo  = Math.max(0, subtotalArs - promoDiscount);

  // Descuento del cupón separado por moneda, con las MISMAS reglas que el backend
  // (backend/src/utils/orderTotals.js): el porcentaje se aplica a cada moneda por su lado, y el
  // cupón de monto fijo —que está expresado en pesos— solo descuenta de la parte en pesos.
  // Antes se usaba couponResult.discountAmount, un único número calculado sobre el total mezclado.
  const cuponTipo  = couponResult?.coupon?.discountType;
  const cuponValor = couponResult?.coupon?.discountValue || 0;
  // Antes (sin la promo): : (cuponTipo === "PERCENTAGE" ? (subtotalArs * cuponValor) / 100 : Math.min(cuponValor, subtotalArs));
  const couponDiscount = !couponResult ? 0
    : (cuponTipo === "PERCENTAGE" ? (despuesPromo * cuponValor) / 100 : Math.min(cuponValor, despuesPromo));
  const couponDiscountUsd = !couponResult ? 0
    : (cuponTipo === "PERCENTAGE" ? (subtotalUsd * cuponValor) / 100 : 0);

  // Antes: const baseTotal = Math.max(0, subtotalArs - couponDiscount);
  const baseTotal      = Math.max(0, despuesPromo - couponDiscount);

  // IVA calculado por producto según su campo ivaRate (10.5% o 21%).
  // Antes: acc + item.price * item.quantity * rate  ← sobre el precio de LISTA.
  // Comentado porque el descuento del cupón va ANTES que el IVA: si se calcula el IVA sobre el
  // precio de lista y después se resta el cupón, la tienda termina regalando también el IVA de la
  // parte descontada. Ahora la base de cada línea baja en la misma proporción que el descuento,
  // igual que hace el backend.
  const factorArs = subtotalArs > 0 ? baseTotal / subtotalArs : 1;
  const ivaAmount = (isMayorista && wantsInvoice)
    ? items.reduce((acc, item) => {
        if ((item.currency || "ARS") === "USD") return acc; // el IVA en dólares va aparte
        const rate = (item.ivaRate ?? 21) / 100;
        return acc + item.price * item.quantity * rate * factorArs;
      }, 0)
    : 0;

  // ── Lo mismo para la parte en DÓLARES ───────────────────────────────────────
  // Faltaba: el resumen calculaba todo en pesos y el total de la parte en dólares no existía,
  // así que un carrito mixto mostraba un "Subtotal" que sumaba las dos monedas como si fueran una.
  const baseTotalUsd  = Math.max(0, subtotalUsd - couponDiscountUsd);
  const factorUsd     = subtotalUsd > 0 ? baseTotalUsd / subtotalUsd : 1;
  const ivaAmountUsd  = (isMayorista && wantsInvoice)
    ? items.reduce((acc, item) => {
        if ((item.currency || "ARS") !== "USD") return acc;
        const rate = (item.ivaRate ?? 21) / 100;
        return acc + item.price * item.quantity * rate * factorUsd;
      }, 0)
    : 0;
  const finalTotalUsd = baseTotalUsd + ivaAmountUsd;
  // Costo de envío: solo la moto tiene precio al comprar (por zona). El del correo lo confirma la tienda.
  const motoAvailable = shippingMethod === "MOTO" && motoQuote?.available === true;
  const shippingCost = motoAvailable ? motoQuote.price : 0;
  const finalTotal   = baseTotal + ivaAmount + shippingCost;

  // Actualizar handler de dirección de envío
  const handleShippingAddressChange = (e) => {
    setShippingAddress((prev) => ({ ...prev, [e.target.name]: e.target.value }));
  };

  // El formulario de dirección se abre debajo de la opción elegida. Al pasar de moto a correo se cierra el de
  // arriba y la opción tocada subiría fuera de la pantalla: se corrige el scroll antes de pintar para que
  // quede donde estaba. { card, top }: la opción y su posición al tocarla.
  const shippingCardPos = useRef(null);
  useLayoutEffect(() => {
    const saved = shippingCardPos.current;
    if (!saved) return;
    shippingCardPos.current = null;
    window.scrollBy(0, saved.card.getBoundingClientRect().top - saved.top);
  }, [shippingMethod]);

  // La moto solo va a CABA y Gran Buenos Aires: si venía de elegir otra provincia para el correo, se limpia.
  const chooseShippingMethod = (method, e) => {
    const card = e.currentTarget.closest("label");
    shippingCardPos.current = { card, top: card.getBoundingClientRect().top };
    setShippingMethod(method);
    if (method === "MOTO" && !["C", "B"].includes(shippingAddress.provinceCode)) {
      setShippingAddress((prev) => ({ ...prev, provinceCode: "" }));
    }
  };

  // Cotizar la moto cuando cambia la dirección. Cruza CP, provincia y localidad: se pide de nuevo con cada
  // cambio de cualquiera de los tres.
  useEffect(() => {
    if (shippingMethod !== "MOTO") return;
    const { postalCode, provinceCode, city } = shippingAddress;
    if (postalCode.trim().length < 4 || !provinceCode) {
      setMotoQuote(null);
      setMotoQuoteLoading(false);
      return;
    }
    let cancelled = false;
    setMotoQuoteLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await shippingApi.motoQuote({ postalCode, provinceCode, city });
        if (!cancelled) setMotoQuote(res.data);
      } catch {
        if (!cancelled) setMotoQuote({ available: false, message: "No pudimos cotizar el envío. Probá de nuevo en un momento." });
      } finally {
        if (!cancelled) setMotoQuoteLoading(false);
      }
    }, 500);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [shippingAddress.postalCode, shippingAddress.provinceCode, shippingAddress.city, shippingMethod, motoQuoteRetry]);

  const handleChange = (e) => {
    setForm({ ...form, [e.target.name]: e.target.value });
  };

  const handleApplyCoupon = async () => {
    if (!couponCode.trim()) return;
    setCouponLoading(true);
    try {
      // Antes se mandaba `subtotal` (suma que mezcla pesos y dólares). El mínimo de compra del
      // cupón está en pesos, así que el backend lo mide contra la parte en pesos — acá va lo mismo
      // para que la validación previa no diga "válido" y después el pedido lo rechace.
      const res = await couponsApi.validate(couponCode.trim(), subtotalArs, form.customerEmail);
      if (res.data.valid) {
        setCouponResult(res.data);
        toast.success(`Cupón aplicado: -${res.data.coupon.discountType === "PERCENTAGE" ? res.data.coupon.discountValue + "%" : formatPrice(res.data.discountAmount)}`);
      } else {
        setCouponResult(null);
        toast.error(res.data.error || "Cupón inválido");
      }
    } catch {
      toast.error("Error al validar el cupón");
    } finally {
      setCouponLoading(false);
    }
  };

  const handleRemoveCoupon = () => {
    setCouponResult(null);
    setCouponCode("");
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submittingRef.current) return; // doble clic: el primero ya está en camino

    if (items.length === 0) {
      toast.error("Tu carrito está vacío");
      return;
    }
    if (hasOutOfStock) {
      toast.error("Hay productos sin stock en tu carrito. Eliminalos para continuar.");
      navigate("/carrito");
      return;
    }
    if (!form.customerName || !form.customerEmail || !form.customerPhone || !form.customerCuit) {
      toast.error("Por favor completá los campos requeridos");
      return;
    }
    // Validar dirección y cotización si el pedido se manda a domicilio
    if (needsAddress) {
      const { streetName, streetNumber, city, provinceCode, postalCode } = shippingAddress;
      if (!streetName.trim() || !streetNumber.trim() || !city.trim() || !provinceCode || !postalCode.trim()) {
        toast.error("Completá todos los datos de la dirección de entrega");
        return;
      }
    }
    if (shippingMethod === "MOTO" && !motoAvailable) {
      toast.error(motoQuote?.message || "Completá la dirección para cotizar el envío en moto");
      return;
    }
    // Antes: if (isMayorista && mayoristaMinimoCompra > 0 && subtotal < mayoristaMinimoCompra)
    if (faltaMinimo) {
      toast.error(`El pedido mínimo mayorista es ${formatPrice(mayoristaMinimoCompra)}`);
      return;
    }

    submittingRef.current = true;
    setLoading(true);
    try {
      const purchase = {
        customerName:  form.customerName,
        customerEmail: form.customerEmail,
        customerPhone: form.customerPhone,
        // customerId vincula la orden a la cuenta del cliente registrado.
        customerId:    customer?.id || null,
        items: items.map((i) => ({
          productId:    i.id,
          quantity:     i.quantity,
          variantId:    i.variantId   || null,
          variantLabel: i.variantLabel || null,
        })),
        // Si el carrito tiene algún ítem en USD, el servidor va a forzar A_CONVENIR de todas formas
        // (ver createOrder) — se manda así también para que la UI post-creación ya lo refleje.
        paymentMethod: isMayorista ? "COTIZACION" : (cartHasUsd ? "A_CONVENIR" : paymentMethod),
        shippingMethod,
        // La dirección va solo si se manda a domicilio. shippingCost (moto) es lo que el cliente ve en
        // pantalla: el servidor calcula el suyo y, si no coincide, avisa en vez de cobrar otro número.
        ...(needsAddress ? { shippingAddress } : {}),
        ...(shippingMethod === "MOTO" ? { shippingCost } : {}),
        wantsInvoice: isMayorista ? wantsInvoice : false,
        ...(couponResult ? { couponCode: couponResult.coupon.code } : {}),
        ...(form.customerNote.trim() ? { customerNote: form.customerNote.trim() } : {}),
      };
      const purchaseKey = JSON.stringify(purchase);

      // Reintento de un pago de MP que no abrió: mismo pedido. Antes cada intento creaba otro pedido
      // PENDING por la misma compra.
      let order = pendingMpOrder.current?.key === purchaseKey ? pendingMpOrder.current.order : null;
      if (!order) {
        // Crear la orden en la BD con el método de pago correspondiente
        const orderRes = await ordersApi.create({
          // Analíticas: vincula el pedido con la sesión anónima que vio los productos
          sessionId:     getSessionId(),
          // Meta: cookies del Pixel (_fbp/_fbc) para atribuir la compra al anuncio cuando el pago se
          // apruebe (el aviso a Meta lo manda el servidor). null si el Pixel no está activo.
          metaBrowser:   getMetaCookies(),
          ...purchase,
        });
        order = orderRes.data;
      }

      // Se chequea el paymentMethod que confirmó el SERVIDOR (order.paymentMethod), no el estado
      // local: el backend puede forzar A_CONVENIR aunque localmente estuviera seleccionado MP
      // (ver createOrder — el enforcement de USD es server-side, no confía en el cliente).
      if (order.paymentMethod === "MERCADOPAGO" && !isMayorista) {
        // ── Flujo MercadoPago: redirigir al gateway ──────────────────────────
        // IMPORTANTE: en dev usar sandboxInitPoint (test); en prod usar initPoint (real).
        pendingMpOrder.current = { key: purchaseKey, order };
        const prefRes    = await paymentsApi.createPreference(order.id).catch((err) => {
          // 4xx: ese pedido ya no se puede pagar (lo cancelaron, ya se procesó): el próximo intento arma
          // uno nuevo. Si MP no respondió (red, 5xx) se reusa.
          const status = err.response?.status;
          if (status >= 400 && status < 500) pendingMpOrder.current = null;
          throw err;
        });
        const redirectUrl = import.meta.env.DEV
          ? prefRes.data.sandboxInitPoint
          : prefRes.data.initPoint;
        window.location.href = redirectUrl;
      } else {
        // ── Flujo manual (Efectivo, Transferencia, Cotización) ───────────────
        await clearCart();
        setSuccessOrder(order);
      }
    } catch (err) {
      const status = err.response?.status;
      // 503 (01/12/2026): el servidor no pudo leer las promociones vigentes y no crea el pedido (antes lo
      // cobraba sin la promo). Se avisa y se vuelven a pedir las promos para que el resumen quede al día.
      // Antes: const msg = err.response?.data?.error || "Error al procesar el pedido";
      const msg = err.response?.data?.error
        || (status === 503 ? "No pudimos verificar las promociones vigentes. Probá de nuevo en un momento." : "Error al procesar el pedido");
      toast.error(msg);
      if (status === 503) reloadPromos();
      // 409: cambió el precio del envío mientras compraba. Se vuelve a cotizar para mostrarle el nuevo.
      if (status === 409) setMotoQuoteRetry((n) => n + 1);
    } finally {
      setLoading(false);
      submittingRef.current = false;
    }
  };

  // ── Pantalla de éxito (no-MP) ────────────────────────────────────────────────
  if (successOrder) {
    const isCotizacion  = successOrder.paymentMethod === "COTIZACION";
    const isACConvenir  = successOrder.paymentMethod === "A_CONVENIR";
    return (
      <div className="storefront min-h-screen flex flex-col bg-[#f8f9ff]">
        <Navbar />
        <main className="flex-1 flex items-center justify-center px-4 py-12">
          <div className="bg-white rounded-2xl border border-[#bdcaba]/30 shadow-[0px_4px_20px_rgba(15,23,42,0.08)] max-w-md w-full p-8 text-center space-y-6">
            {/* Ícono de éxito */}
            <div className="w-20 h-20 rounded-full bg-[#7ffc97]/30 flex items-center justify-center mx-auto">
              <span
                className="material-symbols-outlined text-[48px] text-[#006b2c]"
                style={{ fontVariationSettings: "'FILL' 1" }}
              >
                {isCotizacion ? "description" : isACConvenir ? "handshake" : "check_circle"}
              </span>
            </div>

            {/* Título */}
            <div>
              <h1 className="text-2xl font-extrabold text-[#0b1c30]">
                {isCotizacion ? "¡Cotización enviada!" : isACConvenir ? "¡Pedido registrado!" : "¡Pedido confirmado!"}
              </h1>
              <p className="text-[#565e74] mt-2 text-sm leading-relaxed">
                {isCotizacion
                  ? "Recibimos tu solicitud de cotización. Te contactaremos a la brevedad para coordinar precio y entrega."
                  : isACConvenir
                  ? "Tu pedido incluye artículos con precio en dólares, así que el pago se coordina directamente con nosotros. Te contactaremos a la brevedad."
                  : successOrder.paymentMethod === "TRANSFERENCIA"
                  ? "Recibimos tu pedido. Realizá la transferencia y envianos el comprobante para confirmar."
                  : "Recibimos tu pedido. Nos pondremos en contacto para coordinar el pago y la entrega."}
              </p>
            </div>

            {/* Detalle del pedido */}
            <div className="bg-[#f8f9ff] rounded-xl p-4 text-left space-y-2 border border-[#bdcaba]/30">
              <p className="text-xs text-[#565e74] font-bold uppercase tracking-wider mb-2">
                {isCotizacion ? `Cotización #${successOrder.id}` : `Pedido #${successOrder.id}`}
              </p>
              {successOrder.items.map((item) => (
                <div key={item.id} className="flex justify-between text-sm gap-2">
                  <div>
                    <span className="text-[#0b1c30]">{item.product?.name || "Producto"} x{item.quantity}</span>
                    {/* Variante — visible para cualquier cliente que la haya elegido (antes ocultaba a mayoristas) */}
                    {item.variantLabel && (
                      <span className="text-xs text-[#0051d5] ml-1">({item.variantLabel})</span>
                    )}
                  </div>
                  <span className="font-semibold text-[#0b1c30] shrink-0">{formatPriceWithCurrency(item.price * item.quantity, item.currency)}</span>
                </div>
              ))}
              {/* Descuento por monto: el que guardó el servidor en el pedido (puede diferir del que se
                  mostró antes si la promo terminó justo mientras compraba) */}
              {successOrder.promoDiscount > 0 && (
                <div className="flex justify-between text-sm text-[#006b2c] font-medium border-t border-[#bdcaba]/30 pt-2">
                  <span>{successOrder.promoRule?.name || "Promo"}{successOrder.promoPercent ? ` (${successOrder.promoPercent}%)` : ""}</span>
                  <span>−{formatPrice(successOrder.promoDiscount)}</span>
                </div>
              )}
              {/* Cupón aplicado */}
              {couponResult && (
                <div className="flex justify-between text-sm text-[#006b2c] font-medium border-t border-[#bdcaba]/30 pt-2">
                  <span>
                    Cupón{" "}
                    <span className="font-mono text-xs tracking-widest bg-[#7ffc97]/30 px-1.5 py-0.5 rounded">
                      {couponResult.coupon.code}
                    </span>
                  </span>
                  {/* Antes: −{formatPrice(couponResult.discountAmount)}. Ese monto lo calcula la validación
                      del cupón sobre el subtotal entero; con la promo por monto el cupón va sobre lo que
                      quedó, así que se muestra el que guardó el pedido. */}
                  <span>−{formatPrice(successOrder.couponDiscount ?? couponResult.discountAmount)}</span>
                </div>
              )}
              {/* IVA si solicitó factura — usar el valor real guardado en la orden */}
              {successOrder.ivaAmount > 0 && (
                <div className={`flex justify-between text-sm text-[#565e74] ${!couponResult ? "border-t border-[#bdcaba]/30 pt-2" : ""}`}>
                  <span>IVA</span>
                  <span>+{formatPrice(successOrder.ivaAmount)}</span>
                </div>
              )}
              {successOrder.shippingCost > 0 && (
                <div className="flex justify-between text-sm text-[#565e74]">
                  <span>Envío en moto{successOrder.shippingAddress?.zoneName ? ` (${successOrder.shippingAddress.zoneName})` : ""}</span>
                  <span>+{formatPrice(successOrder.shippingCost)}</span>
                </div>
              )}
              <div className="border-t border-[#bdcaba]/30 pt-2 flex justify-between font-bold text-[#0b1c30]">
                <span>{isCotizacion ? "Total estimado" : "Total"}</span>
                <span>{isACConvenir ? "A convenir" : formatPrice(successOrder.total)}</span>
              </div>
            </div>

            {/* Método de entrega confirmado */}
            <div className="flex items-start gap-3 bg-[#eff4ff] border border-[#bdcaba]/30 rounded-xl px-4 py-3 text-sm text-[#565e74] text-left">
              <span
                className="material-symbols-outlined text-[#006b2c] flex-shrink-0 mt-0.5"
                style={{ fontVariationSettings: "'FILL' 1" }}
              >
                {successOrder.shippingMethod === "CORREO_ARGENTINO"
                  ? "local_post_office"
                  : successOrder.shippingMethod === "MOTO"
                  ? "two_wheeler"
                  : successOrder.shippingMethod === "ENVIO"
                  ? "local_shipping"
                  : "storefront"}
              </span>
              <span>
                {successOrder.shippingMethod === "CORREO_ARGENTINO"
                  ? "Lo enviamos por correo. Te confirmamos el costo por WhatsApp y te pasamos el número de seguimiento cuando esté despachado."
                  : successOrder.shippingMethod === "MOTO"
                  ? (successOrder.shippingAddress?.deliveryDate
                    ? `Lo enviamos en moto. Entrega estimada: ${formatDeliveryDate(successOrder.shippingAddress.deliveryDate)}, una vez acreditado el pago.`
                    : "Lo enviamos en moto una vez aprobada la cotización.")
                  : successOrder.shippingMethod === "ENVIO"
                  ? "Acordamos el envío por WhatsApp una vez confirmado el pedido."
                  : "Retiro en el local — Av. La Plata 744 Timbre 3, CABA."}
                {shippingAddressLines(successOrder.shippingAddress).slice(0, 2).map((line) => (
                  <span key={line} className="block mt-1 font-medium text-[#0b1c30]">{line}</span>
                ))}
              </span>
            </div>

            <p className="text-xs text-[#565e74]">
              Se envió un email con los detalles a <strong>{successOrder.customerEmail}</strong>
            </p>

            <div className="flex flex-col gap-3">
              <Link
                to={isCotizacion ? "/cotizaciones" : "/pedidos"}
                className="w-full py-3.5 bg-[#00873a] text-white font-bold rounded-[10px] hover:brightness-110 transition-all flex items-center justify-center gap-2"
              >
                <span className="material-symbols-outlined text-[20px]">
                  {isCotizacion ? "request_quote" : "receipt_long"}
                </span>
                {isCotizacion ? "Ver mis cotizaciones" : "Ver mis pedidos"}
              </Link>
              <div className="flex gap-3">
                <Link
                  to="/"
                  className="flex-1 py-3 border border-[#bdcaba] text-[#0b1c30] font-semibold rounded-[10px] hover:bg-[#dce9ff]/30 transition-colors text-center text-sm"
                >
                  Ir al inicio
                </Link>
                <Link
                  to="/catalogo"
                  className="flex-1 py-3 border border-[#bdcaba] text-[#0b1c30] font-semibold rounded-[10px] hover:bg-[#dce9ff]/30 transition-colors text-center text-sm"
                >
                  Seguir comprando
                </Link>
              </div>
            </div>
          </div>
        </main>
        <Footer />
      </div>
    );
  }

  // ── Carrito que todavía no llegó, o que no se pudo cargar (01/12/2026) ─────────
  // Antes caían los dos en "Tu carrito está vacío" (abajo): un error de red reemplazaba el formulario por
  // ese cartel y el cliente creía que había perdido lo que eligió.
  if (items.length === 0 && (loadingCustomer || !cartLoaded)) {
    return (
      <div className="storefront min-h-screen flex flex-col bg-[#f8f9ff]">
        <Navbar />
        <div className="flex-1 flex items-center justify-center py-32" aria-busy="true">
          <div className="w-8 h-8 border-4 border-[#00873a] border-t-transparent rounded-full animate-spin" />
        </div>
        <Footer />
      </div>
    );
  }
  if (items.length === 0 && cartLoadError) {
    return (
      <div className="storefront min-h-screen flex flex-col bg-[#f8f9ff]">
        <Navbar />
        <div className="flex-1 flex flex-col items-center justify-center py-32 px-6 text-center">
          <span className="material-symbols-outlined text-[80px] text-[#bdcaba] mb-6">cloud_off</span>
          <p className="text-2xl font-bold text-[#0b1c30] mb-2">No pudimos cargar tu carrito</p>
          <p className="text-[#565e74] mb-8">Revisá tu conexión y probá de nuevo. Tus productos no se perdieron.</p>
          <button
            onClick={reloadCart}
            className="flex items-center gap-2 px-8 py-3 bg-[#00873a] text-white font-bold rounded-[10px] hover:brightness-110 transition-all"
          >
            <span className="material-symbols-outlined text-[20px]">refresh</span>
            Reintentar
          </button>
        </div>
        <Footer />
      </div>
    );
  }

  // ── Carrito vacío ────────────────────────────────────────────────────────────
  if (items.length === 0) {
    return (
      <div className="storefront min-h-screen flex flex-col bg-[#f8f9ff]">
        <Navbar />
        <div className="flex-1 flex flex-col items-center justify-center py-32">
          <span className="material-symbols-outlined text-[80px] text-[#bdcaba] mb-6">shopping_cart</span>
          <p className="text-2xl font-bold text-[#0b1c30] mb-2">Tu carrito está vacío</p>
          <p className="text-[#565e74] mb-8">Agregá productos desde el catálogo para empezar.</p>
          <Link
            to="/catalogo"
            className="flex items-center gap-2 px-8 py-3 bg-[#00873a] text-white font-bold rounded-[10px] hover:brightness-110 transition-all"
          >
            <span className="material-symbols-outlined text-[20px]">store</span>
            Ver productos
          </Link>
        </div>
        <Footer />
      </div>
    );
  }

  // ── submitLabel — comentado: la lógica se inlinea en el botón del sidebar para combinar
  // texto + ícono Material Symbol de forma limpia, que no era posible retornando un string.
  // const submitLabel = () => {
  //   if (loading) return null;
  //   if (isMayorista) return "Enviar cotización →";
  //   if (paymentMethod === "MERCADOPAGO") return `Pagar ${formatPrice(finalTotal)} con MercadoPago →`;
  //   return `Confirmar pedido — ${formatPrice(finalTotal)} →`;
  // };

  // Clases de input reutilizables para consistencia visual.
  // text-base md:text-sm: 16 px en el celular (antes text-sm, 14 px: Safari del iPhone hacía zoom en cada
  // campo del checkout). Los campos de contacto llevan autoComplete para que el teléfono los complete.
  const inputCls = "w-full bg-[#eff4ff] border border-[#bdcaba]/50 rounded-lg px-3 py-3 text-[#0b1c30] placeholder:text-[#565e74]/60 focus:outline-none focus:border-[#0051d5] transition-colors text-base md:text-sm";

  // Clases de radio card: activa (borde verde) vs. inactiva
  const radioCardCls = (active) =>
    `flex items-center gap-4 p-4 rounded-xl cursor-pointer transition-all ${
      active
        ? "border-2 border-[#006b2c] bg-[#006b2c]/5"
        : "border border-[#bdcaba]/50 hover:border-[#bdcaba] bg-white"
    }`;

  // Dirección de entrega (correo y moto). Se muestra debajo de la opción elegida, no de la última.
  // Las dos usan el mismo formulario: al cambiar de una a la otra, lo escrito se conserva (vive en el estado).
  const addressForm = (
    <div className="border border-[#bdcaba]/50 rounded-xl p-4 space-y-3 bg-[#eff4ff]/40">
      <p className="text-xs font-bold uppercase tracking-wider text-[#565e74]">Dirección de entrega</p>

      {/* Calle + Número */}
      <div className="flex gap-2">
        <div className="flex-1">
          <label htmlFor="ship-street" className="block text-xs text-[#565e74] mb-1">Calle *</label>
          <input
            id="ship-street"
            type="text"
            name="streetName"
            autoComplete="address-line1"
            value={shippingAddress.streetName}
            onChange={handleShippingAddressChange}
            className={inputCls}
            placeholder="Av. Corrientes"
            maxLength={100}
            required
          />
        </div>
        <div className="w-24">
          <label htmlFor="ship-number" className="block text-xs text-[#565e74] mb-1">Número *</label>
          <input
            id="ship-number"
            type="text"
            name="streetNumber"
            value={shippingAddress.streetNumber}
            onChange={handleShippingAddressChange}
            className={inputCls}
            placeholder="1234"
            maxLength={10}
            required
          />
        </div>
      </div>

      {/* Piso + Depto */}
      <div className="flex gap-2">
        <div className="flex-1">
          <label htmlFor="ship-floor" className="block text-xs text-[#565e74] mb-1">Piso</label>
          <input
            id="ship-floor"
            type="text"
            name="floor"
            value={shippingAddress.floor}
            onChange={handleShippingAddressChange}
            className={inputCls}
            placeholder="2"
            maxLength={10}
          />
        </div>
        <div className="flex-1">
          <label htmlFor="ship-apartment" className="block text-xs text-[#565e74] mb-1">Depto</label>
          <input
            id="ship-apartment"
            type="text"
            name="apartment"
            value={shippingAddress.apartment}
            onChange={handleShippingAddressChange}
            className={inputCls}
            placeholder="B"
            maxLength={10}
          />
        </div>
      </div>

      {/* Localidad */}
      <div>
        <label htmlFor="ship-city" className="block text-xs text-[#565e74] mb-1">Localidad o barrio *</label>
        <input
          id="ship-city"
          type="text"
          name="city"
          autoComplete="address-level2"
          value={shippingAddress.city}
          onChange={handleShippingAddressChange}
          className={inputCls}
          placeholder="Morón"
          maxLength={80}
          required
        />
      </div>

      {/* Provincia + CP */}
      <div className="flex gap-2">
        <div className="flex-1">
          <label htmlFor="ship-province" className="block text-xs text-[#565e74] mb-1">Provincia *</label>
          <select
            id="ship-province"
            name="provinceCode"
            value={shippingAddress.provinceCode}
            onChange={handleShippingAddressChange}
            className={inputCls}
            required
          >
            <option value="">Elegí…</option>
            {PROVINCES
              .filter((p) => shippingMethod !== "MOTO" || p.code === "C" || p.code === "B")
              .map((p) => (
                <option key={p.code} value={p.code}>{p.name}</option>
              ))}
          </select>
        </div>
        <div className="w-32">
          <label htmlFor="ship-postal" className="block text-xs text-[#565e74] mb-1">Código Postal *</label>
          <input
            id="ship-postal"
            type="text"
            name="postalCode"
            autoComplete="postal-code"
            value={shippingAddress.postalCode}
            onChange={handleShippingAddressChange}
            className={inputCls}
            placeholder="1425"
            maxLength={10}
            required
          />
        </div>
      </div>

      {/* Indicaciones + quién recibe */}
      <div>
        <label htmlFor="ship-references" className="block text-xs text-[#565e74] mb-1">Indicaciones para la entrega</label>
        <input
          id="ship-references"
          type="text"
          name="references"
          value={shippingAddress.references}
          onChange={handleShippingAddressChange}
          className={inputCls}
          placeholder="Entre calles, timbre, horario…"
          maxLength={200}
        />
      </div>
      <div>
        <label htmlFor="ship-recipient" className="block text-xs text-[#565e74] mb-1">¿Recibe otra persona?</label>
        <input
          id="ship-recipient"
          type="text"
          name="recipientName"
          value={shippingAddress.recipientName}
          onChange={handleShippingAddressChange}
          className={inputCls}
          placeholder="Nombre y apellido (si no sos vos)"
          maxLength={100}
        />
      </div>

      {/* Resultado de la cotización de la moto */}
      {shippingMethod === "MOTO" && motoQuoteLoading && (
        <div className="flex items-center gap-2 text-xs text-[#565e74] pt-1">
          <span className="w-3 h-3 border-2 border-[#565e74] border-t-transparent rounded-full animate-spin inline-block" />
          Cotizando envío...
        </div>
      )}
      {shippingMethod === "MOTO" && !motoQuoteLoading && motoAvailable && (
        <div className="flex items-center justify-between gap-3 text-sm bg-white border border-[#bdcaba]/50 rounded-lg px-3 py-2">
          <span className="text-[#565e74]">
            <strong className="text-[#0b1c30]">{motoQuote.zoneName}</strong>
            {" · "}
            {isMayorista ? "Sale una vez aprobada la cotización" : motoDeliveryText(motoQuote.delivery)}
          </span>
          <span className="font-bold text-[#006b2c] flex-shrink-0">{formatPrice(motoQuote.price)}</span>
        </div>
      )}
      {shippingMethod === "MOTO" && !motoQuoteLoading && motoQuote && !motoQuote.available && (
        <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
          {motoQuote.message}
        </div>
      )}
      {shippingMethod === "MOTO" && !motoQuoteLoading && !motoQuote && (
        <p className="text-xs text-[#565e74]">Completá la provincia y el código postal para ver el precio y cuándo llega.</p>
      )}
    </div>
  );

  // ── Formulario de checkout ───────────────────────────────────────────────────
  return (
    <div className="storefront min-h-screen flex flex-col bg-[#f8f9ff]">
      <Navbar />
      <main className="flex-1 max-w-[1280px] mx-auto px-6 py-12 w-full">

        {/* Encabezado */}
        <div className="mb-8">
          <h1 className="text-4xl font-bold text-[#0b1c30] tracking-tight">
            {isMayorista ? "Solicitar cotización" : "Finalizar compra"}
          </h1>
        </div>

        {/* El form envuelve ambas columnas para que el botón del sidebar pueda submitear */}
        <form onSubmit={handleSubmit}>
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">

            {/* ── Columna izquierda: formulario (8 cols) ─────────────────────── */}
            <div className="lg:col-span-8 space-y-6">

              {/* ── Sección: Tus datos ── */}
              <section className="bg-white border border-[#bdcaba]/30 rounded-xl p-6 shadow-[0px_4px_20px_rgba(15,23,42,0.05)]">
                <div className="flex items-center gap-2 mb-6">
                  <span className="material-symbols-outlined text-[#006b2c]">person</span>
                  <h2 className="text-xl font-semibold text-[#0b1c30]">Tus datos</h2>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* Nombre */}
                  <div className="space-y-1">
                    <label className="block text-xs font-semibold uppercase tracking-wider text-[#565e74]">
                      Nombre completo *
                    </label>
                    <input
                      type="text"
                      name="customerName"
                      autoComplete="name"
                      value={form.customerName}
                      onChange={handleChange}
                      className={inputCls}
                      placeholder="Ej: María González"
                      required
                    />
                  </div>
                  {/* Email */}
                  <div className="space-y-1">
                    <label className="block text-xs font-semibold uppercase tracking-wider text-[#565e74]">
                      Email *
                    </label>
                    <input
                      type="email"
                      name="customerEmail"
                      autoComplete="email"
                      autoCapitalize="none"
                      value={form.customerEmail}
                      onChange={handleChange}
                      className={inputCls}
                      placeholder="tu@email.com"
                      required
                    />
                    <p className="text-xs text-[#565e74]/70 mt-1">
                      {isMayorista
                        ? "Recibirás los detalles de la cotización en este email."
                        : "Recibirás la confirmación de tu pedido en este email."}
                    </p>
                  </div>
                  {/* Teléfono */}
                  <div className="space-y-1">
                    <label className="block text-xs font-semibold uppercase tracking-wider text-[#565e74]">
                      Teléfono *
                    </label>
                    <input
                      type="tel"
                      name="customerPhone"
                      autoComplete="tel"
                      value={form.customerPhone}
                      onChange={handleChange}
                      className={inputCls}
                      placeholder="+54 11 1234-5678"
                      required
                    />
                  </div>
                  {/* Documento */}
                  <div className="space-y-1">
                    <label className="block text-xs font-semibold uppercase tracking-wider text-[#565e74]">
                      Documento *
                    </label>
                    <div className="flex gap-2">
                      {/* Segmented control para tipo de documento */}
                      <div className="flex rounded-lg border border-[#bdcaba]/50 overflow-hidden text-sm">
                        {["DNI", "CUIT", "CUIL"].map((type) => (
                          <button
                            key={type}
                            type="button"
                            onClick={() => setForm((p) => ({ ...p, documentType: type }))}
                            className={`px-3 py-2 font-semibold transition-colors ${
                              form.documentType === type
                                ? "bg-[#0b1c30] text-white"
                                : "bg-[#eff4ff] text-[#565e74] hover:bg-[#dce9ff]"
                            }`}
                          >
                            {type}
                          </button>
                        ))}
                      </div>
                      {/* Número de documento */}
                      <input
                        type="text"
                        name="customerCuit"
                        value={form.customerCuit}
                        onChange={handleChange}
                        className={`${inputCls} flex-1`}
                        placeholder={form.documentType === "DNI" ? "12345678" : "20-12345678-9"}
                        required
                      />
                    </div>
                  </div>
                </div>
                {/* Comentarios — full width debajo del grid */}
                <div className="mt-4 space-y-1">
                  <label className="block text-xs font-semibold uppercase tracking-wider text-[#565e74]">
                    Comentarios u observaciones
                  </label>
                  <textarea
                    name="customerNote"
                    value={form.customerNote}
                    onChange={handleChange}
                    rows={3}
                    maxLength={500}
                    className={`${inputCls} resize-none`}
                    placeholder="Ej: entregar en horario de la tarde, producto de regalo, consulta especial..."
                  />
                  <p className="text-xs text-[#565e74]/70 mt-1">{form.customerNote.length}/500</p>
                </div>
              </section>

              {/* ── MAYORISTA: "Precio a convenir" ─────────────────────────────── */}
              {isMayorista && (
                <div className="p-6 rounded-xl border-2 border-[#006b2c] bg-[#006b2c]/5">
                  <div className="flex items-center gap-3 mb-2">
                    <span
                      className="material-symbols-outlined text-[#006b2c]"
                      style={{ fontVariationSettings: "'FILL' 1" }}
                    >
                      handshake
                    </span>
                    <h3 className="font-semibold text-[#0b1c30]">Precio a convenir</h3>
                  </div>
                  <p className="text-sm text-[#3e4a3d] leading-relaxed">
                    Enviaremos tu cotización para confirmar la disponibilidad de stock de todos los productos
                    solicitados. Te contactaremos a la brevedad con la confirmación y los detalles de entrega.
                  </p>
                </div>
              )}

              {/* ── MINORISTA con ítems en USD: "A convenir" — no puede pagar por MP/Efectivo/Transferencia ── */}
              {!isMayorista && cartHasUsd && (
                <div className="p-6 rounded-xl border-2 border-[#006b2c] bg-[#006b2c]/5">
                  <div className="flex items-center gap-3 mb-2">
                    <span
                      className="material-symbols-outlined text-[#006b2c]"
                      style={{ fontVariationSettings: "'FILL' 1" }}
                    >
                      handshake
                    </span>
                    <h3 className="font-semibold text-[#0b1c30]">Pago a convenir</h3>
                  </div>
                  <p className="text-sm text-[#3e4a3d] leading-relaxed">
                    Tu carrito incluye productos con precio en dólares — no se pueden pagar por
                    MercadoPago, efectivo o transferencia directamente. Registramos tu pedido y te
                    contactamos a la brevedad para coordinar el pago y la entrega.
                  </p>
                </div>
              )}

              {/* ── MINORISTA: Método de pago ──────────────────────────────────── */}
              {!isMayorista && !cartHasUsd && (
                <section className="bg-white border border-[#bdcaba]/30 rounded-xl p-6 shadow-[0px_4px_20px_rgba(15,23,42,0.05)]">
                  <div className="flex items-center gap-2 mb-6">
                    <span className="material-symbols-outlined text-[#006b2c]">payments</span>
                    <h2 className="text-xl font-semibold text-[#0b1c30]">Método de pago</h2>
                  </div>
                  <div className="space-y-3">

                    {/* MercadoPago */}
                    <label className={radioCardCls(paymentMethod === "MERCADOPAGO")}>
                      <input
                        type="radio"
                        name="paymentMethod"
                        value="MERCADOPAGO"
                        checked={paymentMethod === "MERCADOPAGO"}
                        onChange={() => setPaymentMethod("MERCADOPAGO")}
                        className="h-5 w-5 accent-[#006b2c] flex-shrink-0"
                      />
                      <IconMP />
                      <div className="flex-1">
                        <p className="font-semibold text-[#0b1c30] text-sm">MercadoPago</p>
                        <p className="text-xs text-[#565e74]">Tarjeta de crédito, débito o efectivo</p>
                      </div>
                    </label>

                    {/* Efectivo */}
                    <label className={radioCardCls(paymentMethod === "EFECTIVO")}>
                      <input
                        type="radio"
                        name="paymentMethod"
                        value="EFECTIVO"
                        checked={paymentMethod === "EFECTIVO"}
                        onChange={() => setPaymentMethod("EFECTIVO")}
                        className="h-5 w-5 accent-[#006b2c] flex-shrink-0"
                      />
                      <IconCash />
                      <div className="flex-1">
                        <p className="font-semibold text-[#0b1c30] text-sm">Efectivo</p>
                        <p className="text-xs text-[#565e74]">Te contactamos para coordinar el pago y la entrega</p>
                      </div>
                    </label>

                    {/* Transferencia bancaria */}
                    <label className={radioCardCls(paymentMethod === "TRANSFERENCIA")}>
                      <input
                        type="radio"
                        name="paymentMethod"
                        value="TRANSFERENCIA"
                        checked={paymentMethod === "TRANSFERENCIA"}
                        onChange={() => setPaymentMethod("TRANSFERENCIA")}
                        className="h-5 w-5 accent-[#006b2c] flex-shrink-0"
                      />
                      <IconTransfer />
                      <div className="flex-1">
                        <p className="font-semibold text-[#0b1c30] text-sm">Transferencia bancaria</p>
                        <p className="text-xs text-[#565e74]">Envianos el comprobante para confirmar tu pedido</p>
                      </div>
                    </label>

                  </div>
                </section>
              )}

              {/* ── Método de entrega (todos los clientes) ─────────────────────── */}
              <section className="bg-white border border-[#bdcaba]/30 rounded-xl p-6 shadow-[0px_4px_20px_rgba(15,23,42,0.05)]">
                <div className="flex items-center gap-2 mb-6">
                  <span className="material-symbols-outlined text-[#006b2c]">local_shipping</span>
                  <h2 className="text-xl font-semibold text-[#0b1c30]">Método de entrega</h2>
                </div>
                <div className="space-y-3">

                  {/* Retirar en el local */}
                  <label className={radioCardCls(shippingMethod === "RETIRO")}>
                    <input
                      type="radio"
                      name="shippingMethod"
                      value="RETIRO"
                      checked={shippingMethod === "RETIRO"}
                      onChange={(e) => chooseShippingMethod("RETIRO", e)}
                      className="h-5 w-5 accent-[#006b2c] flex-shrink-0"
                    />
                    <span
                      className="material-symbols-outlined text-[#006b2c] flex-shrink-0"
                      style={{ fontVariationSettings: "'FILL' 1" }}
                    >
                      storefront
                    </span>
                    <div className="flex-1">
                      <p className="font-semibold text-[#0b1c30] text-sm">Retirar en el local</p>
                      <p className="text-xs text-[#565e74]">Av. La Plata 744 Timbre 3, CABA · Coordinamos el horario por WhatsApp</p>
                    </div>
                    <span className="text-xs font-bold text-[#006b2c] flex-shrink-0">Gratis</span>
                  </label>

                  {/* Acordar envío */}
                  <label className={radioCardCls(shippingMethod === "ENVIO")}>
                    <input
                      type="radio"
                      name="shippingMethod"
                      value="ENVIO"
                      checked={shippingMethod === "ENVIO"}
                      onChange={(e) => chooseShippingMethod("ENVIO", e)}
                      className="h-5 w-5 accent-[#006b2c] flex-shrink-0"
                    />
                    <span className="material-symbols-outlined text-[#565e74] flex-shrink-0">local_shipping</span>
                    <div className="flex-1">
                      <p className="font-semibold text-[#0b1c30] text-sm">Acordar envío</p>
                      <p className="text-xs text-[#565e74]">Coordinamos la forma y costo de envío por WhatsApp una vez confirmado el pedido</p>
                    </div>
                    <span className="material-symbols-outlined text-[#bdcaba] text-[18px] flex-shrink-0">handshake</span>
                  </label>

                  {/* Envío a domicilio: por correo a todo el país, o en moto en CABA y GBA. Los dos usan
                      el mismo formulario de dirección (addressForm), que se abre debajo del elegido. */}
                  <p className="text-xs font-bold uppercase tracking-wider text-[#565e74] pt-2">Envío a domicilio</p>

                  {/* Moto: precio por zona, según la dirección */}
                  <label className={radioCardCls(shippingMethod === "MOTO")}>
                    <input
                      type="radio"
                      name="shippingMethod"
                      value="MOTO"
                      checked={shippingMethod === "MOTO"}
                      onChange={(e) => chooseShippingMethod("MOTO", e)}
                      className="h-5 w-5 accent-[#006b2c] flex-shrink-0"
                    />
                    <span className="material-symbols-outlined text-[#565e74] flex-shrink-0">two_wheeler</span>
                    <div className="flex-1">
                      <p className="font-semibold text-[#0b1c30] text-sm">Envío en moto</p>
                      <p className="text-xs text-[#565e74]">CABA, Gran Buenos Aires y La Plata · Llega en el día o al siguiente, según la hora. Precio según tu zona</p>
                    </div>
                    {motoAvailable && <span className="text-xs font-bold text-[#006b2c] flex-shrink-0">{formatPrice(motoQuote.price)}</span>}
                  </label>

                  {shippingMethod === "MOTO" && addressForm}

                  {/* Correo: todavía sin tarifas integradas, el costo lo confirma la tienda */}
                  <label className={radioCardCls(shippingMethod === "CORREO_ARGENTINO")}>
                    <input
                      type="radio"
                      name="shippingMethod"
                      value="CORREO_ARGENTINO"
                      checked={shippingMethod === "CORREO_ARGENTINO"}
                      onChange={(e) => chooseShippingMethod("CORREO_ARGENTINO", e)}
                      className="h-5 w-5 accent-[#006b2c] flex-shrink-0"
                    />
                    <span className="material-symbols-outlined text-[#565e74] flex-shrink-0">local_post_office</span>
                    <div className="flex-1">
                      <p className="font-semibold text-[#0b1c30] text-sm">Envío por correo</p>
                      <p className="text-xs text-[#565e74]">A todo el país · Te confirmamos el costo por WhatsApp antes de despacharlo</p>
                    </div>
                    <span className="text-xs font-medium text-[#565e74] flex-shrink-0">A confirmar</span>
                  </label>

                  {shippingMethod === "CORREO_ARGENTINO" && addressForm}

                </div>
              </section>

              {/* Aviso de compra mínima mayorista.
                  Antes: isMayorista && mayoristaMinimoCompra > 0 && subtotal < mayoristaMinimoCompra */}
              {faltaMinimo && (
                <div className="bg-amber-50 border border-amber-300 rounded-xl px-4 py-3 flex items-start gap-3 text-sm">
                  <span
                    className="material-symbols-outlined text-amber-600 flex-shrink-0"
                    style={{ fontVariationSettings: "'FILL' 1" }}
                  >
                    warning
                  </span>
                  <div>
                    <p className="font-semibold text-amber-800">Mínimo de compra no alcanzado</p>
                    <p className="text-amber-700 mt-0.5">
                      El pedido mínimo mayorista es <strong>{formatPrice(mayoristaMinimoCompra)}</strong>.
                      Te faltan <strong>{formatPrice(mayoristaMinimoCompra - subtotalArs)}</strong> para continuar.
                    </p>
                  </div>
                </div>
              )}

            </div>

            {/* ── Columna derecha: sidebar resumen (4 cols) ──────────────────── */}
            <div className="lg:col-span-4 sticky top-24">
              <div className="bg-[#d3e4fe] border border-[#bdcaba]/30 rounded-xl overflow-hidden shadow-lg">

                {/* Header del sidebar */}
                <div className="p-4 bg-[#3e4a3d]/5 border-b border-[#bdcaba]/30">
                  <h3 className="text-lg font-semibold text-[#0b1c30]">Resumen del pedido</h3>
                </div>

                <div className="p-4 space-y-4">

                  {/* Aviso de precios actualizados. Va como banner además del detalle por item:
                      la lista scrollea (max-h-72), así que un item con precio cambiado puede quedar
                      fuera de vista justo cuando el cliente está por confirmar. */}
                  {items.some((i) => i.priceChanged) && (
                    <div className="flex gap-2 items-start bg-amber-50 border border-amber-200 rounded-lg p-3">
                      <span className="material-symbols-outlined text-[18px] text-amber-700 shrink-0">info</span>
                      {/* Antes: "Actualizamos algunos precios desde que agregaste...". Desde el 28/11/2026 el
                          servidor solo marca priceChanged cuando el precio BAJÓ (si subió, el cliente ve
                          solo el de hoy, sin aviso; ver priceDropped en cart.routes.js). */}
                      <p className="text-xs text-amber-800 leading-relaxed">
                        <span className="font-bold">¡Bajaron algunos precios</span> desde que
                        agregaste los productos al carrito! Los importes de abajo son los vigentes.
                      </p>
                    </div>
                  )}

                  {/* Lista de items */}
                  <div className="space-y-3 max-h-72 overflow-y-auto">
                    {items.map((item) => {
                      const img  = item.images?.[0];
                      const key  = item.cartItemId ?? item.id;
                      // SEGURIDAD: precio siempre de item.price, nunca editable por el cliente.
                      // Antes existía un input editable con lápiz para mayoristas (removido).
                      const price = item.price;
                      // const isEditing = editingPriceId === key; // removido junto con la edición
                      return (
                        <div key={key} className="flex gap-3">
                          <div className="w-14 h-14 rounded-lg overflow-hidden bg-white flex-shrink-0 border border-[#bdcaba]/30">
                            {img ? (
                              <ProductImage src={img} size={128} alt={item.name} className="w-full h-full object-cover" />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center text-xl">📦</div>
                            )}
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-semibold text-[#0b1c30] truncate">{item.name}</p>
                            {/* Variante seleccionada — visible para cualquier cliente que la haya elegido */}
                            {item.variantLabel && (
                              <div className="flex flex-wrap gap-1 mt-0.5">
                                {item.variantLabel.split(" / ").map((v, vi) => (
                                  <span key={vi} className="inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-[#dbe1ff] text-[#00174b]">
                                    {v}
                                  </span>
                                ))}
                              </div>
                            )}
                            {/* Antes: formatPrice(price) — ARS hardcodeado, así que un producto en
                                dólares se mostraba con el "$" de pesos en el resumen del pedido. */}
                            <p className="text-xs text-[#565e74]">x{item.quantity} · {formatPriceWithCurrency(price, item.currency)} c/u</p>
                            <p className="text-sm font-bold text-[#0b1c30]">{formatPriceWithCurrency(price * item.quantity, item.currency)}</p>
                            {/* El precio cambió desde que lo agregó al carrito (ver CartContext).
                                Acá es donde más importa avisar: está por confirmar el pedido. */}
                            {item.priceChanged && (
                              <p className="text-[11px] font-semibold text-amber-700 mt-0.5">
                                Antes{" "}
                                <span className="line-through">
                                  {formatPriceWithCurrency(item.previousPrice, item.currency)}
                                </span>{" "}
                                c/u
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <hr className="border-[#bdcaba]/30" />

                  {/* Cupón de descuento */}
                  {couponResult ? (
                    <div className="flex items-center justify-between text-sm text-[#006b2c] font-medium bg-[#7ffc97]/20 rounded-lg px-3 py-2">
                      <div>
                        <span className="font-mono font-bold text-xs tracking-widest">{couponResult.coupon.code}</span>
                        <span className="ml-2">
                          {couponResult.coupon.discountType === "PERCENTAGE"
                            ? `−${couponResult.coupon.discountValue}%`
                            : `−${formatPrice(couponResult.discountAmount)}`}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={handleRemoveCoupon}
                        className="text-[#006b2c] hover:text-red-500 text-xs underline"
                      >
                        Quitar
                      </button>
                    </div>
                  ) : (
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={couponCode}
                        onChange={(e) => setCouponCode(upperKeepingCursor(e.target))}
                        onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), handleApplyCoupon())}
                        placeholder="Código de cupón"
                        className="flex-1 bg-white border border-[#bdcaba]/50 rounded-lg px-3 py-2 text-sm font-mono tracking-widest text-[#0b1c30] placeholder:text-[#565e74]/50 focus:outline-none focus:border-[#0051d5] transition-colors"
                      />
                      <button
                        type="button"
                        onClick={handleApplyCoupon}
                        disabled={couponLoading || !couponCode.trim()}
                        className="px-3 py-2 bg-[#565e74] text-white text-sm font-bold rounded-lg hover:brightness-110 transition-all disabled:opacity-50"
                      >
                        {couponLoading ? "..." : "Aplicar"}
                      </button>
                    </div>
                  )}

                  {/* Cálculos */}
                  <div className="space-y-2 pt-1">
                    {/* Antes: {cartHasUsd ? ... }
                        ESTE ERA EL BUG. cartHasUsd es `!isMayorista && hay USD`: sirve para decidir
                        el método de pago (a los mayoristas no les aplica porque siempre van por
                        COTIZACION), pero NO para decidir cómo se muestran los montos. Resultado: a un
                        MAYORISTA con dólares en el carrito le caía la rama de "todo en pesos" y veía
                        un Subtotal que sumaba $55.000 + USD 7.000 = "$62.000".
                        Para mostrar hay que preguntar solamente si el carrito tiene dólares. */}
                    {hayUsdEnCarrito ? (
                      // Carrito con ítems en USD: subtotales separados por moneda, sin mezclar
                      // (no hay conversión automática en el sistema — ver PaymentMethod.A_CONVENIR).
                      <>
                        {subtotalArs > 0 && (
                          <div className="flex justify-between text-sm text-[#565e74]">
                            <span>Subtotal ARS</span>
                            <span>{formatPrice(subtotalArs)}</span>
                          </div>
                        )}
                        <div className="flex justify-between text-sm text-[#565e74]">
                          <span>Subtotal USD</span>
                          <span>{formatPriceWithCurrency(subtotalUsd, "USD")}</span>
                        </div>
                      </>
                    ) : (
                      <div className="flex justify-between text-sm text-[#565e74]">
                        <span>Subtotal ({items.reduce((s, i) => s + i.quantity, 0)} productos)</span>
                        <span>{formatPrice(subtotal)}</span>
                      </div>
                    )}

                    {/* Descuento por monto (Black Friday): va antes del cupón porque se aplica primero */}
                    {promoDiscount > 0 && (
                      <div className="flex justify-between items-start text-sm text-[#006b2c] font-semibold">
                        <span>{promoInfo.promo.name} ({promoInfo.percent}%)</span>
                        <span>−{formatPrice(promoDiscount)}</span>
                      </div>
                    )}
                    <CartPromoNotice summary={promoInfo} />
                    {/* No se pudieron leer las promos vigentes (01/12/2026). Antes no se avisaba y el total
                        se mostraba sin el descuento como si no hubiera ninguna promo. */}
                    {promosError && (
                      <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                        <span className="material-symbols-outlined text-[16px] flex-shrink-0 mt-0.5">sell</span>
                        <span>
                          No pudimos verificar las promociones vigentes: el total puede no incluir algún descuento.{" "}
                          <button
                            type="button"
                            onClick={reloadPromos}
                            disabled={promosLoading}
                            className="font-semibold underline underline-offset-2 disabled:opacity-60"
                          >
                            {promosLoading ? "Verificando…" : "Reintentar"}
                          </button>
                        </span>
                      </div>
                    )}
                    {/* Hay productos pero el último pedido del carrito falló: puede estar desactualizado */}
                    {cartLoadError && (
                      <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                        <span className="material-symbols-outlined text-[16px] flex-shrink-0 mt-0.5">cloud_off</span>
                        <span>
                          No pudimos actualizar tu carrito: puede que algún precio o stock haya cambiado.{" "}
                          <button type="button" onClick={reloadCart} className="font-semibold underline underline-offset-2">
                            Reintentar
                          </button>
                        </span>
                      </div>
                    )}

                    {(couponDiscount > 0 || couponDiscountUsd > 0) && (
                      <div className="flex justify-between items-start text-sm text-[#006b2c] font-semibold">
                        <span>Descuento cupón</span>
                        {/* Las dos monedas por separado: un cupón de porcentaje descuenta en pesos
                            y en dólares, y nunca se suman entre sí.
                            Antes iban en una sola línea unidas por " + " → "−$5.500 + USD 700", que
                            se leía como una suma y peleaba con el signo menos. Ahora cada monto va en
                            su renglón con su propio "−", igual que el Total de más abajo. */}
                        <span className="text-right leading-tight">
                          {couponDiscount > 0 && <div>−{formatPrice(couponDiscount)}</div>}
                          {couponDiscountUsd > 0 && <div>−{formatPriceWithCurrency(couponDiscountUsd, "USD")}</div>}
                        </span>
                      </div>
                    )}

                    {/* Opción de factura con IVA — solo para mayoristas */}
                    {isMayorista && (
                      <label className="flex items-center gap-2.5 py-1 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={wantsInvoice}
                          onChange={(e) => setWantsInvoice(e.target.checked)}
                          className="w-4 h-4 rounded border-[#bdcaba] accent-[#006b2c] cursor-pointer"
                        />
                        <span className="text-sm text-[#0b1c30]">
                          Quiero factura <span className="text-[#565e74] font-normal">(+ IVA)</span>
                        </span>
                      </label>
                    )}

                    {/* Línea de IVA — visible solo cuando está tildado */}
                    {(ivaAmount > 0 || ivaAmountUsd > 0) && (
                      <div className="flex justify-between items-start text-sm text-[#565e74]">
                        <span>IVA</span>
                        {/* El IVA de los ítems en dólares se muestra aparte, nunca sumado al de pesos.
                            Un renglón por moneda, cada uno con su "+" (antes iban unidos por " + ",
                            que hacía parecer que había que sumarlos entre sí). */}
                        <span className="text-right leading-tight">
                          {ivaAmount > 0 && <div>+{formatPrice(ivaAmount)}</div>}
                          {ivaAmountUsd > 0 && <div>+{formatPriceWithCurrency(ivaAmountUsd, "USD")}</div>}
                        </span>
                      </div>
                    )}

                    {/* Línea de envío: la moto con su precio; en correo y moto sin cotizar, aclarado */}
                    {shippingCost > 0 && (
                      <div className="flex justify-between text-sm text-[#565e74]">
                        <span>Envío en moto ({motoQuote.zoneName})</span>
                        <span>+{formatPrice(shippingCost)}</span>
                      </div>
                    )}
                    {shippingMethod === "MOTO" && shippingCost === 0 && !motoQuoteLoading && (
                      <div className="text-xs text-[#565e74]/70 italic">Envío en moto: completá la dirección para cotizar</div>
                    )}
                    {shippingMethod === "CORREO_ARGENTINO" && (
                      <div className="flex justify-between text-sm text-[#565e74]">
                        <span>Envío por correo</span>
                        <span>A confirmar</span>
                      </div>
                    )}

                    {(isMayorista || cartHasUsd) && (
                      <div className="flex justify-between text-sm text-[#006b2c] font-semibold">
                        <span>Precio final</span>
                        <span>A convenir</span>
                      </div>
                    )}

                    <div className="flex justify-between font-bold text-lg text-[#0b1c30] border-t border-[#bdcaba]/40 pt-3">
                      <span>{isMayorista ? "Total estimado" : "Total"}</span>
                      {/* Antes: cartHasUsd ? "A convenir" : formatPrice(finalTotal)
                          Al mayorista le caía siempre el else y veía un único número en pesos que
                          no correspondía con el subtotal de arriba. Ahora:
                          - minorista con dólares → "A convenir" (el pago se coordina, igual que antes)
                          - mayorista con dólares → los dos totales, cada uno en su moneda
                          - sin dólares → el total en pesos de siempre */}
                      {cartHasUsd ? (
                        <span className="text-[#006b2c]">A convenir</span>
                      ) : hayUsdEnCarrito ? (
                        <span className="text-[#006b2c] text-right leading-tight">
                          {/* La moto se cobra en pesos aunque los productos estén en dólares */}
                          {(subtotalArs > 0 || shippingCost > 0) && <div>{formatPrice(finalTotal)}</div>}
                          <div>{formatPriceWithCurrency(finalTotalUsd, "USD")}</div>
                        </span>
                      ) : (
                        <span className="text-[#006b2c]">{formatPrice(finalTotal)}</span>
                      )}
                    </div>
                  </div>

                  {/* Botón de checkout */}
                  <button
                    type="submit"
                    disabled={
                      loading ||
                      // Antes: (isMayorista && mayoristaMinimoCompra > 0 && subtotal < mayoristaMinimoCompra)
                      faltaMinimo ||
                      // Bloquear la moto hasta tener precio: que el botón no diga un total sin el envío
                      (shippingMethod === "MOTO" && (motoQuoteLoading || !motoAvailable))
                    }
                    className="w-full py-4 bg-[#006b2c] text-white font-semibold rounded-xl shadow-lg hover:scale-[1.02] active:scale-95 transition-all flex items-center justify-center gap-2 group disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:scale-100 mt-2"
                  >
                    {loading ? (
                      <>
                        <span className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                        <span>Procesando...</span>
                      </>
                    ) : motoQuoteLoading && shippingMethod === "MOTO" ? (
                      <>
                        <span className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                        <span>Cotizando envío...</span>
                      </>
                    ) : (
                      <>
                        <span>
                          {isMayorista
                            ? "Enviar cotización"
                            : cartHasUsd
                            ? "Confirmar pedido · a convenir"
                            : paymentMethod === "MERCADOPAGO"
                            ? `Pagar ${formatPrice(finalTotal)} con MercadoPago`
                            : `Confirmar pedido · ${formatPrice(finalTotal)}`}
                        </span>
                        <span className="material-symbols-outlined text-[20px] group-hover:translate-x-1 transition-transform">
                          arrow_forward
                        </span>
                      </>
                    )}
                  </button>

                  {/* Nota de seguridad */}
                  <div className="flex items-center justify-center gap-2 text-xs text-[#565e74] opacity-70">
                    <span className="material-symbols-outlined text-[16px]">lock</span>
                    <span>Pago 100% seguro y encriptado</span>
                  </div>

                </div>
              </div>
            </div>

          </div>
        </form>
      </main>
      <Footer />
    </div>
  );
}
