import { useState, useEffect, useId } from "react";
import Ico from "./Ico";
import { Link } from "react-router-dom";
import { useCart } from "../context/CartContext";
import { useCustomerAuth } from "../context/CustomerAuthContext";
import { useWishlist } from "../context/WishlistContext";
import { getImageUrl, productsApi } from "../services/api";
import FitText from "./FitText";
import toast from "react-hot-toast";
import { formatPrice as formatPriceWithCurrency } from "../utils/formatPrice";
// Fotos de producto al tamaño justo y con carga diferida (ver components/ProductImage.jsx)
import ProductImage from "./ProductImage";
// Tarjeta llamativa para los productos con algún tilde (Más vendido / Oferta / Destacado)
import { productHighlight, secondaryHighlights } from "../utils/productHighlight";
import "./product-highlight.css";

// Convierte HTML del editor rico a texto plano para la card.
// Usar el DOM en vez de regex para decodificar también entidades (&amp; → &, &nbsp; → espacio, etc.)
function stripHtml(html) {
  if (!html) return "";
  const tmp = document.createElement("div");
  tmp.innerHTML = html;
  return (tmp.textContent || tmp.innerText || "").replace(/\s+/g, " ").trim();
}

// Llamas de "Oportunidad única": lenguas de fuego en una franja de 500×100 que se estira al ancho del
// cuerpo de la tarjeta (donde están el título y el precio), por DETRÁS del texto y apagadas, para que
// se lea todo. Antes iban sobre la foto y la tapaban (lo pidió sacar el dueño, 01/12/2026).
// Se anima cada capa entera (el contenedor), no cada llama: son 2 elementos animados por tarjeta en vez de 10.
const flamePath = (x, top) =>
  `M${x + 50},100 C${x + 14},100 ${x + 4},${top + 74} ${x + 18},${top + 52} C${x + 23},${top + 64} ${x + 31},${top + 66} ${x + 33},${top + 57} ` +
  `C${x + 29},${top + 38} ${x + 41},${top + 20} ${x + 48},${top} C${x + 61},${top + 20} ${x + 79},${top + 36} ${x + 83},${top + 60} ` +
  `C${x + 86},${top + 72} ${x + 88},${top + 82} ${x + 81},${top + 91} C${x + 76},100 ${x + 64},100 ${x + 50},100 Z`;
const FLAMES_FRONT = [[0, 16], [100, 0], [200, 24], [300, 6], [400, 18]].map(([x, t]) => flamePath(x, t));
const FLAMES_BACK  = [[-50, 10], [50, 22], [150, 2], [250, 26], [350, 12]].map(([x, t]) => flamePath(x, t));
function Flames() {
  // Ids propios por tarjeta (useId): con un id fijo, todas las tarjetas apuntaban al degradé de la primera
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const backId = `ph-fb-${uid}`, frontId = `ph-ff-${uid}`;
  return (
    <>
      <div className="ph-flames ph-flames-back">
        <svg viewBox="0 0 500 100" preserveAspectRatio="none">
          <defs>
            <linearGradient id={backId} x1="0" y1="1" x2="0" y2="0">
              <stop offset="0" stopColor="#5a0000" />
              <stop offset="1" stopColor="#a81000" stopOpacity="0.8" />
            </linearGradient>
          </defs>
          {FLAMES_BACK.map((d, i) => <path key={i} d={d} fill={`url(#${backId})`} />)}
        </svg>
      </div>
      <div className="ph-flames">
        <svg viewBox="0 0 500 100" preserveAspectRatio="none">
          <defs>
            <linearGradient id={frontId} x1="0" y1="1" x2="0" y2="0">
              <stop offset="0" stopColor="#8a0000" />
              <stop offset="0.6" stopColor="#d01a0a" />
              <stop offset="1" stopColor="#ff5a1a" stopOpacity="0.7" />
            </linearGradient>
          </defs>
          {FLAMES_FRONT.map((d, i) => <path key={i} d={d} fill={`url(#${frontId})`} />)}
        </svg>
      </div>
    </>
  );
}

// Fuego del cuerpo de "Oportunidad única": brillo rojo en la unión con la foto, llamas y chispas,
// todo detrás del texto (ver .ph-body-fx en product-highlight.css)
const BodyFire = () => (
  <div className="ph-body-fx" aria-hidden="true">
    <div className="ph-seam" />
    <Flames />
    {[0, 1, 2].map((i) => <span key={i} className="ph-ember" />)}
  </div>
);

// Brillito de cuatro puntas de "Destacado"
const SPARKLE = <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 0c.6 5.6 2.4 9.4 12 12-9.6 2.6-11.4 6.4-12 12-.6-5.6-2.4-9.4-12-12 9.6-2.6 11.4-6.4 12-12z" /></svg>;

// Lo que va sobre la foto de la tarjeta llamativa: el efecto del tema, la cinta con el motivo y los
// iconitos de los otros tildes. A nivel de módulo a propósito: definido adentro de ProductCard era un
// componente nuevo en cada render, React lo desmontaba y montaba otra vez, y al agregar algo al
// carrito se reiniciaban todas las animaciones.
// Efecto según el tema: chispas (Más vendido), destello (Oferta), brillitos (Destacado).
// "Oportunidad única" deja la foto limpia: su fuego va en el cuerpo (BodyFire).
function HighlightOverlay({ highlight, extras }) {
  if (!highlight) return null;
  return (
    <>
      <div className="ph-fx" aria-hidden="true">
        {highlight.key === "hotSeller" && [0, 1, 2].map((i) => <span key={i} className="ph-ember" />)}
        {highlight.key === "onSale" && <span className="ph-flash" />}
        {highlight.key === "featured" && [0, 1, 2, 3].map((i) => <span key={i} className="ph-sparkle">{SPARKLE}</span>)}
      </div>
      {/* Los íconos son texto de una fuente ("local_fire_department"): aria-hidden, si no el lector de
          pantalla los lee como parte del nombre del link */}
      <span className="ph-ribbon">
        <span className="material-symbols-outlined" aria-hidden="true">{highlight.icon}</span>
        <span className="ph-ribbon-text">{highlight.ribbon || highlight.label}</span>
      </span>
      {extras.length > 0 && (
        <div className="ph-extra">
          {extras.map((h) => (
            <span key={h.key} title={h.label} aria-hidden="true" className={`material-symbols-outlined ph-x-${h.key}`}>{h.icon}</span>
          ))}
          <span className="sr-only">{`También: ${extras.map((h) => h.label).join(", ")}`}</span>
        </div>
      )}
    </>
  );
}

// skipHighlight: tildes que en ese lugar no hacen la tarjeta especial (ej. "onSale" con el filtro
// "En oferta" del catálogo, donde todos lo son). Ver utils/productHighlight.js.
// preview: miniatura del admin (components/admin/ProductCardPreview.jsx). Se ve como la ve un cliente
// minorista sin sesión: no mira el carrito ni los favoritos del navegador del admin, ni su sesión de
// cliente si tuviera una. Que no se pueda tocar lo resuelve el envoltorio (inert).
export default function ProductCard({ product, viewMode = "grid", skipHighlight, preview = false }) {
  const { addItem, items: cartItems } = useCart();
  const { customer: sessionCustomer } = useCustomerAuth();
  const { toggle, isInWishlist: inWishlist } = useWishlist();
  const customer = preview ? null : sessionCustomer;
  const items = preview ? [] : cartItems;
  const isInWishlist = (id) => (preview ? false : inWishlist(id));
  const [variantModal, setVariantModal] = useState(false);
  const [fullProduct, setFullProduct] = useState(null);   // datos completos con attributes + variants
  const [loadingProduct, setLoadingProduct] = useState(false);
  const [selectedAttrs, setSelectedAttrs] = useState({});  // { [attrName]: value }
  const [addingVariant, setAddingVariant] = useState(false);
  const [variantQty, setVariantQty] = useState(1);
  // imgIdx: índice de la foto visible en la card — permite pasar el carrusel sin entrar al producto
  const [imgIdx, setImgIdx] = useState(0);

  // Moneda del producto. Vale para todos sus precios, incluidos los que salen de una variante:
  // la variante define el número, el producto la unidad (ver effectiveCurrency en utils/pricing.js).
  const formatPrice = (price) => formatPriceWithCurrency(price, product.currency || "ARS");

  // Cantidad actual de este producto en el carrito
  const cartQty = items.find((i) => i.id === product.id)?.quantity || 0;

  const isMayorista = customer?.type === "MAYORISTA";
  // hasActiveVariants: variantes VISIBLES para este cliente — se basa en _count.variants, que el
  // backend filtra según la visibilidad de la variante y el tipo de cliente (visibleFor query param).
  // Antes había un hard-code !isMayorista que bloqueaba mayoristas; ahora la decisión es del admin
  // al setear la visibility de cada variante (MINORISTA / MAYORISTA / AMBOS).
  // Se usa solo para decidir el texto del modal ("elegí opciones" vs "elegí cantidad").
  const hasActiveVariants = (product._count?.variants ?? 0) > 0;
  // hasVariants: si el producto USA variantes, sin importar si son visibles para este cliente.
  // product.hasVariants lo manda el backend sin filtrar por visibilidad (ver getProducts).
  // OJO: no usar _count.variants acá — si TODAS las variantes de un producto son, por ej.,
  // solo-MINORISTA, un cliente MAYORISTA vería _count.variants = 0 aunque el producto tenga
  // variantes con stock real, y product.stock (del padre) nunca se sincroniza cuando hay
  // variantes, así que caería siempre en "Sin stock" por error.
  const hasVariants = product.hasVariants ?? (product._count?.variants ?? 0) > 0;

  // Sin stock: si el producto tiene variantes (visibles o no para este cliente), el padre no
  // tiene un stock confiable — no lo marcamos sin stock (el backend ya garantiza que solo listó
  // el producto si hay stock en algún lado, visible o no, para permitir pedir cotización).
  // Para productos sin variantes: si stockUnlimited es true nunca está sin stock; si no, chequear.
  const outOfStock = hasVariants
    ? false
    : !product.stockUnlimited && (product.stock === 0 || cartQty >= product.stock);

  // Tilde que manda para la tarjeta llamativa (null = tarjeta normal) y los otros, en chiquito
  const highlight = productHighlight(product, { skip: skipHighlight });
  const extraHighlights = secondaryHighlights(product, highlight);
  const highlightOverlay = <HighlightOverlay highlight={highlight} extras={extraHighlights} />;
  // Botón de compra: el texto visible ("¡Lo quiero!", "Agregar"...) y un nombre accesible que lo incluye
  // y dice qué hace (el ícono add_shopping_cart va con aria-hidden)
  const ctaText = highlight ? (outOfStock ? "Máximo en carrito" : highlight.cta) : "Agregar";
  const ctaAria = highlight && outOfStock ? "Máximo en carrito" : highlight ? `${highlight.cta} Agregar al carrito` : "Agregar al carrito";

  // Al abrir el modal: cargar datos completos del producto (attributes + variants)
  useEffect(() => {
    if (!variantModal) {
      setFullProduct(null);
      setSelectedAttrs({});
      setVariantQty(1);
      return;
    }
    setLoadingProduct(true);
    // Pasamos visibleFor para que el backend filtre las variantes según el tipo de cliente
    const visibleFor = customer?.type === "MAYORISTA" ? "MAYORISTA" : "MINORISTA";
    productsApi.getById(product.id, { visibleFor })
      .then((res) => setFullProduct(res.data))
      .catch(console.error)
      .finally(() => setLoadingProduct(false));
  }, [variantModal, product.id, customer?.type]);

  // Variante activa: la que coincide exactamente con selectedAttrs
  const allAttrsSelected = fullProduct?.attributes?.length > 0 &&
    fullProduct.attributes.every((a) => selectedAttrs[a.name]);

  const activeVariant = (() => {
    if (!fullProduct || !allAttrsSelected) return null;
    return (fullProduct.variants || []).find((v) => {
      const combo = Array.isArray(v.combination)
        ? v.combination
        : (typeof v.combination === "string" ? JSON.parse(v.combination) : null);
      if (!combo) return false;
      return combo.every((c) => selectedAttrs[c.name] === c.value);
    }) || null;
  })();

  // modalHasAttrs: el modal muestra selectores de variantes; si no, es solo de cantidad.
  // Antes: fullProduct?.attributes?.length > 0
  // No alcanzaba con que EXISTAN atributos: hay que tener además al menos una variante visible para
  // este cliente. Si el producto usa variantes pero todas están restringidas al otro tipo de cliente
  // (ej. atributo "Color" solo-MINORISTA y el que mira es MAYORISTA), pedirle que elija una opción
  // no tiene sentido — ninguna elección resuelve a una variante real y el ítem terminaba yendo al
  // carrito con variantId null igual. En ese caso se le pide solo la cantidad: el pedido entra como
  // cotización y el admin le asigna la variante al aprobarla (OrderItem.variantByAdmin).
  const modalHasAttrs = fullProduct?.attributes?.length > 0 && (fullProduct?.variants?.length ?? 0) > 0;
  // Datos del producto para el modal: la ficha recién pedida (fullProduct) apenas llega; mientras tanto, el
  // resumen de la tarjeta. Antes el precio, el subtotal y el stock del modal salían siempre de `product`, que
  // puede ser viejo (la grilla cargada hace rato, o un favorito guardado en el navegador) (01/12/2026).
  const modalProduct = fullProduct || product;
  // Tope de cantidad para productos SIN variantes (lo que queda de stock menos lo ya carriteado)
  // Antes: product.stockUnlimited ? null : Math.max(0, (product.stock || 0) - cartQty)
  const noVariantMax = modalProduct.stockUnlimited ? null : Math.max(0, (modalProduct.stock || 0) - cartQty);
  // Tope de cantidad CON variante elegida: su stock menos lo que ya hay de ESA variante en el carrito
  // (se busca por variantId para no frenar otras variantes del mismo producto). Mismo criterio que
  // ProductDetail (availableStock): sin tope si la variante es ilimitada o si compra un mayorista (va como
  // cotización y el checkout mira la suma de las variantes); null también mientras no eligió una variante.
  // Antes el "+" de este modal no tenía tope: se podían cargar 10 de una variante con 3 y recién lo
  // frenaba el checkout.
  const variantCartQty = activeVariant
    ? items.find((i) => i.id === product.id && i.variantId === activeVariant.id)?.quantity || 0
    : 0;
  const variantMax = activeVariant && !activeVariant.stockUnlimited && !isMayorista
    ? Math.max(0, (activeVariant.stock || 0) - variantCartQty)
    : null;
  // Al cambiar de variante, la cantidad elegida se acomoda al tope de la nueva
  useEffect(() => {
    if (variantMax != null && variantQty > variantMax) setVariantQty(Math.max(1, variantMax));
  }, [activeVariant?.id, variantMax]); // eslint-disable-line react-hooks/exhaustive-deps
  // "+" del selector de cantidad con variantes (las dos vistas). Antes: setVariantQty((q) => q + 1)
  const incVariantQty = (e) => {
    e.preventDefault();
    setVariantQty((q) => (variantMax != null && q >= variantMax ? q : q + 1));
  };
  // Stock que queda de la variante elegida (al lado del selector, como en el modal sin variantes)
  const variantStockHint = variantMax != null && (
    <span className="text-xs text-slate-400 whitespace-nowrap">
      {variantMax > 0 ? `Stock: ${variantMax}` : "Ya tenés todo el stock en el carrito"}
    </span>
  );
  // Botón "Agregar" del modal deshabilitado: cargando, agregando, o (con variantes) opciones incompletas/sin stock
  // (o ya está en el carrito todo el stock de la variante elegida: variantMax === 0)
  const modalAddDisabled = addingVariant || loadingProduct || (modalHasAttrs
    ? (!allAttrsSelected || (activeVariant && !activeVariant.stockUnlimited && activeVariant.stock === 0) || variantMax === 0)
    : !fullProduct);

  // Precio unitario efectivo del producto (según tipo de cliente, con oferta si aplica)
  // Antes leía `product` (el resumen de la tarjeta); ahora modalProduct: la ficha fresca apenas llega (01/12/2026)
  const productEffectivePrice = (() => {
    const p = modalProduct;
    if (isMayorista && p.wholesalePrice) {
      return (p.wholesaleSalePrice && p.wholesaleSalePrice < p.wholesalePrice)
        ? p.wholesaleSalePrice
        : p.wholesalePrice;
    }
    return (p.salePrice && p.salePrice < p.price) ? p.salePrice : p.price;
  })();

  // Precio unitario dentro del modal: el de la variante elegida (si define precio propio) o el del producto
  const modalUnitPrice = (() => {
    if (modalHasAttrs) {
      if (!allAttrsSelected || !activeVariant) return null; // hasta no elegir todo, el precio varía
      if (isMayorista) {
        if (activeVariant.wholesalePrice != null) {
          return (activeVariant.wholesaleSalePrice != null && activeVariant.wholesaleSalePrice < activeVariant.wholesalePrice)
            ? activeVariant.wholesaleSalePrice
            : activeVariant.wholesalePrice;
        }
      } else {
        if (activeVariant.price != null) {
          return (activeVariant.salePrice != null && activeVariant.salePrice < activeVariant.price)
            ? activeVariant.salePrice
            : activeVariant.price;
        }
      }
      return productEffectivePrice; // variante sin precio propio → hereda el del producto
    }
    return productEffectivePrice;
  })();

  // Moneda del precio mostrado en el modal: la del producto. La variante no tiene moneda propia
  // (define el número, no la unidad), así que da igual cuál esté seleccionada.
  // Antes: activeVariant?.currency || fullProduct?.currency || product.currency || "ARS"
  // Se sigue prefiriendo fullProduct sobre product: fullProduct es la ficha completa que trae el
  // modal, y `product` el resumen de la card, que puede estar desactualizado.
  const modalUnitCurrency = fullProduct?.currency || product.currency || "ARS";

  // Bloque de precio del modal: precio unitario + subtotal en chico (precio × cantidad)
  const ModalPriceInfo = () => {
    if (modalUnitPrice == null) return null;
    return (
      <div className="flex items-end justify-between gap-3 pt-1 border-t border-slate-100 mt-1">
        <div>
          <p className="text-xs font-bold text-slate-500 uppercase tracking-wide mt-2">Precio</p>
          <p className="text-lg font-bold text-slate-900">{formatPriceWithCurrency(modalUnitPrice, modalUnitCurrency)}</p>
        </div>
        <p className="text-xs text-slate-500 pb-1">
          Subtotal: <span className="font-semibold text-slate-700">{formatPriceWithCurrency(modalUnitPrice * variantQty, modalUnitCurrency)}</span>
        </p>
      </div>
    );
  };

  // Cuerpo del modal para productos SIN variantes: solo selector de cantidad (+ aviso de tiers)
  const QtyOnlyBody = () => (
    <>
      {(() => {
        const tiers = isMayorista ? fullProduct?.wholesalePriceTiers : fullProduct?.priceTiers;
        const hasTiers = Array.isArray(tiers) && tiers.length > 0;
        if (!hasTiers) return null;
        return (
          <div className="bg-blue-50 border border-blue-200 rounded-xl px-3 py-2.5 flex items-center justify-between gap-3">
            <p className="text-xs text-blue-700 font-medium leading-snug">
              <Ico name="savings" /> Este producto tiene mejores precios llevando cantidad
            </p>
            <Link
              to={`/producto/${product.slug || product.id}`}
              onClick={() => setVariantModal(false)}
              className="text-xs font-semibold text-blue-600 hover:text-blue-800 whitespace-nowrap underline underline-offset-2 transition-colors flex-shrink-0"
            >
              Ver publicación →
            </Link>
          </div>
        );
      })()}
      <div className="flex items-center justify-between gap-3 pt-1">
        <div className="flex items-center gap-3">
          <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">Cantidad</span>
          <div className="flex items-center border border-slate-200 rounded-xl overflow-hidden">
            <button
              type="button"
              onClick={(e) => { e.preventDefault(); setVariantQty((q) => Math.max(1, q - 1)); }}
              className="px-3 py-1.5 text-slate-600 hover:bg-slate-100 font-bold text-base transition-colors"
            >−</button>
            <span className="px-4 py-1.5 text-sm font-semibold text-slate-800 min-w-[2.5rem] text-center">{variantQty}</span>
            <button
              type="button"
              onClick={(e) => { e.preventDefault(); setVariantQty((q) => (noVariantMax != null && q >= noVariantMax) ? q : q + 1); }}
              className="px-3 py-1.5 text-slate-600 hover:bg-slate-100 font-bold text-base transition-colors"
            >+</button>
          </div>
        </div>
        <span className="text-xs text-slate-400 whitespace-nowrap">
          {/* Antes: product.stockUnlimited — ahora la ficha fresca (modalProduct) */}
          {modalProduct.stockUnlimited ? "Stock disponible" : `Stock: ${noVariantMax}`}
        </span>
      </div>
      {/* Precio unitario + subtotal según la cantidad elegida */}
      <ModalPriceInfo />
    </>
  );

  const handleAddVariantToCart = async (e) => {
    e.preventDefault();
    // Producto SIN variantes ELEGIBLES por este cliente: el modal es solo de cantidad — agrega
    // directo con la qty elegida. Antes: const hasAttrs = fullProduct?.attributes?.length > 0;
    // Se usa modalHasAttrs (atributos Y variantes visibles) para no caer en el camino de variantes
    // cuando no hay ninguna que el cliente pueda elegir: ahí activeVariant siempre es null y el ítem
    // se agregaba igual, pero con variantId null y una etiqueta de variante que no le corresponde.
    const hasAttrs = modalHasAttrs;
    if (!hasAttrs) {
      setAddingVariant(true);
      try {
        await addItem(fullProduct || product, variantQty);
        toast.success(`"${product.name}" ×${variantQty} agregado al carrito`);
        setVariantModal(false); // sin opciones que seguir eligiendo — se cierra
      } catch (err) {
        toast.error(err.response?.data?.error || "No se pudo agregar al carrito");
      } finally {
        setAddingVariant(false);
        setVariantQty(1);
      }
      return;
    }
    if (!allAttrsSelected) {
      toast.error("Seleccioná todas las opciones");
      return;
    }
    if (activeVariant && !activeVariant.stockUnlimited && activeVariant.stock === 0) {
      toast.error("Esta variante no tiene stock");
      return;
    }
    // Nunca más que el tope de la variante (como safeQty en ProductDetail), por si la cantidad quedó de antes
    const qty = variantMax != null ? Math.min(variantQty, variantMax) : variantQty;
    if (qty < 1) {
      toast.error("Ya tenés en el carrito todo el stock de esta opción");
      return;
    }
    setAddingVariant(true);
    const variantLabel = activeVariant
      ? activeVariant.combination.map((c) => `${c.name}: ${c.value}`).join(" / ")
      : null;
    // Precio de la variante según tipo de cliente. Si la variante no tiene precio definido,
    // caemos a null para que CartContext use el del producto padre.
    const variantPrice = (() => {
      if (!activeVariant) return null;
      if (isMayorista) {
        if (activeVariant.wholesaleSalePrice != null && activeVariant.wholesalePrice != null
            && activeVariant.wholesaleSalePrice < activeVariant.wholesalePrice) return activeVariant.wholesaleSalePrice;
        if (activeVariant.wholesalePrice != null) return activeVariant.wholesalePrice;
      } else {
        if (activeVariant.salePrice != null && activeVariant.price != null
            && activeVariant.salePrice < activeVariant.price) return activeVariant.salePrice;
        if (activeVariant.price != null) return activeVariant.price;
      }
      return null;
    })();
    try {
      // Antes: addItem(fullProduct, variantQty, ...) — sin tope
      await addItem(fullProduct, qty, variantPrice, activeVariant?.id || null, variantLabel);
      toast.success(`"${product.name}"${variantLabel ? ` (${variantLabel})` : ""} ×${qty} agregado al carrito`);
      // No cerramos el modal: el cliente puede seguir eligiendo otra variante
      setSelectedAttrs({});
      setVariantQty(1);
    } catch (err) {
      toast.error(err.response?.data?.error || "No se pudo agregar al carrito");
    } finally {
      setAddingVariant(false);
    }
  };

  const handleAddToCart = (e) => {
    e.preventDefault(); // Evitar que navegue al detalle al hacer click en el botón
    if (outOfStock || product.priceHidden) return;
    // Sin cuenta también se agrega (el carrito queda en el navegador: ver CartContext). Antes mandaba a
    // iniciar sesión: if (!customer) { navigate(withReturnTo("/login", routerLocation)); return; }
    // Antes: solo los productos con variantes abrían el modal; sin variantes se agregaba directo:
    // if (hasActiveVariants) {
    //   setVariantModal(true);
    //   return;
    // }
    // addItem(product);
    // toast.success(`"${product.name}" agregado al carrito`);
    // Ahora TODOS los productos abren el modal: con variantes pide opciones + cantidad,
    // sin variantes pide solo la cantidad deseada (pedido del cliente).
    setVariantModal(true);
  };

  // Antes: const img = product.images?.[0];
  // Ahora la card muestra la foto del índice actual del mini-carrusel (flechas en la imagen).
  const imgs = product.images || [];
  const img = imgs[imgIdx] ?? imgs[0];

  // Flechas del mini-carrusel de la card (preventDefault: la card es un <Link>)
  const prevImg = (e) => {
    e.preventDefault(); e.stopPropagation();
    setImgIdx((i) => (i - 1 + imgs.length) % imgs.length);
  };
  const nextImg = (e) => {
    e.preventDefault(); e.stopPropagation();
    setImgIdx((i) => (i + 1) % imgs.length);
  };

  // Controles superpuestos del carrusel: flechas + puntitos (solo si hay más de una foto)
  const CarouselControls = () => imgs.length > 1 ? (
    <>
      <button
        type="button"
        onClick={prevImg}
        aria-label="Foto anterior"
        // ph-arrow: en la tarjeta llamativa del celular se ocultan (la cinta tapaba esta flecha)
        className="ph-arrow absolute left-1.5 top-1/2 -translate-y-1/2 z-10 w-7 h-7 flex items-center justify-center rounded-full bg-white/85 shadow hover:bg-white transition-colors text-slate-600"
      >
        <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" /></svg>
      </button>
      <button
        type="button"
        onClick={nextImg}
        aria-label="Foto siguiente"
        className="ph-arrow absolute right-1.5 top-1/2 -translate-y-1/2 z-10 w-7 h-7 flex items-center justify-center rounded-full bg-white/85 shadow hover:bg-white transition-colors text-slate-600"
      >
        <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
      </button>
      <div className="absolute bottom-1.5 left-1/2 -translate-x-1/2 z-10 flex gap-1">
        {imgs.map((_, i) => (
          <span key={i} className={`w-1.5 h-1.5 rounded-full transition-colors ${i === imgIdx ? "bg-[#00873a]" : "bg-slate-300"}`} />
        ))}
      </div>
    </>
  ) : null;

  // ── Vista lista ────────────────────────────────────────────────────────────
  if (viewMode === "list") {
    return (
      <>
      {variantModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
          onClick={(e) => { e.preventDefault(); setVariantModal(false); }}
        >
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-3 p-4 border-b border-slate-100">
              {img ? <ProductImage src={img} size={128} alt={product.name} className="w-16 h-16 object-cover rounded-xl flex-shrink-0 border border-slate-100" />
                : <div className="w-16 h-16 rounded-xl bg-slate-100 flex items-center justify-center text-2xl flex-shrink-0"><Ico name="inventory_2" size="1em" /></div>}
              <div className="flex-1 min-w-0">
                <Link to={`/producto/${product.slug || product.id}`} onClick={() => setVariantModal(false)} className="font-bold text-slate-900 text-sm leading-tight line-clamp-2 hover:text-blue-600 transition-colors">{product.name}</Link>
                <p className="text-xs text-slate-400 mt-0.5">{hasActiveVariants ? "Elegí las opciones para agregar al carrito" : "Elegí la cantidad para agregar al carrito"}</p>
              </div>
              <button onClick={(e) => { e.preventDefault(); setVariantModal(false); }} className="flex-shrink-0 text-slate-400 hover:text-slate-600 transition-colors p-1">
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="p-4 space-y-4">
              {loadingProduct ? (
                <div className="flex items-center justify-center py-8">
                  <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" />
                </div>
              ) : modalHasAttrs ? (
                <>
                  {(() => {
                    const tiers = isMayorista ? fullProduct?.wholesalePriceTiers : fullProduct?.priceTiers;
                    const hasTiers = Array.isArray(tiers) && tiers.length > 0;
                    if (!hasTiers) return null;
                    return (
                      <div className="bg-[#eff4ff] border border-[#bdcaba]/50 rounded-xl px-3 py-2.5 flex items-center justify-between gap-3">
                        <p className="text-xs text-[#0b1c30] font-medium leading-snug">
                          <Ico name="savings" /> Este producto tiene mejores precios llevando cantidad
                        </p>
                        <Link
                          to={`/producto/${product.slug || product.id}`}
                          onClick={() => setVariantModal(false)}
                          className="text-xs font-semibold text-[#006b2c] hover:text-[#004d1c] whitespace-nowrap underline underline-offset-2 transition-colors flex-shrink-0"
                        >
                          Ver publicación →
                        </Link>
                      </div>
                    );
                  })()}
                  {fullProduct.attributes.map((attr) => (
                    <div key={attr.id}>
                      <p className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-2">
                        {attr.name}
                        {selectedAttrs[attr.name] && (
                          <span className="ml-2 text-blue-600 normal-case font-semibold">{selectedAttrs[attr.name]}</span>
                        )}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {attr.values
                          // Solo mostrar valores que tengan al menos una variante visible para este cliente
                          // (fullProduct.variants ya viene filtrado por visibility desde el backend)
                          .filter((v) => (fullProduct.variants || []).some((pv) => {
                            const combo = Array.isArray(pv.combination)
                              ? pv.combination
                              : (typeof pv.combination === "string" ? JSON.parse(pv.combination) : null);
                            return combo?.some((c) => c.name === attr.name && c.value === v.value);
                          }))
                          .map((v) => {
                          const isSelected = selectedAttrs[attr.name] === v.value;
                          const relevantVariants = (fullProduct.variants || []).filter((pv) => {
                            const combo = Array.isArray(pv.combination)
                              ? pv.combination
                              : (typeof pv.combination === "string" ? JSON.parse(pv.combination) : null);
                            return combo?.some((c) => c.name === attr.name && c.value === v.value);
                          });
                          const soldOut = relevantVariants.length > 0 &&
                            relevantVariants.every((pv) => !pv.stockUnlimited && pv.stock === 0);
                          return (
                            <button
                              key={v.id}
                              type="button"
                              onClick={(e) => {
                                e.preventDefault();
                                if (!soldOut) setSelectedAttrs((prev) => ({ ...prev, [attr.name]: v.value }));
                              }}
                              className={`px-3 py-1.5 rounded-lg text-sm font-medium border-2 transition-all ${
                                isSelected
                                  ? "border-[#006b2c] bg-[#006b2c]/5 text-[#006b2c]"
                                  : soldOut
                                    ? "border-[#bdcaba]/30 bg-[#f8f9ff] text-[#bdcaba] cursor-not-allowed line-through"
                                    : "border-[#bdcaba]/50 hover:border-[#006b2c]/60 text-[#565e74]"
                              }`}
                            >
                              {v.value}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  {!allAttrsSelected && (
                    <p className="text-xs text-amber-600 font-medium"><Ico name="warning" /> Seleccioná todas las opciones para continuar</p>
                  )}
                  {allAttrsSelected && activeVariant && !activeVariant.stockUnlimited && activeVariant.stock === 0 && (
                    <p className="text-xs text-red-500 font-medium">✕ Esta combinación no tiene stock</p>
                  )}
                  <div className="flex items-center gap-3 pt-1">
                    <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">Cantidad</span>
                    <div className="flex items-center border border-slate-200 rounded-xl overflow-hidden">
                      <button
                        type="button"
                        onClick={(e) => { e.preventDefault(); setVariantQty((q) => Math.max(1, q - 1)); }}
                        className="px-3 py-1.5 text-slate-600 hover:bg-slate-100 font-bold text-base transition-colors"
                      >−</button>
                      <span className="px-4 py-1.5 text-sm font-semibold text-slate-800 min-w-[2.5rem] text-center">{variantQty}</span>
                      <button
                        type="button"
                        onClick={incVariantQty}
                        className="px-3 py-1.5 text-slate-600 hover:bg-slate-100 font-bold text-base transition-colors"
                      >+</button>
                    </div>
                    {variantStockHint}
                  </div>
                  {/* Precio de la variante elegida + subtotal según cantidad */}
                  <ModalPriceInfo />
                </>
              ) : fullProduct ? (
                /* Producto SIN variantes: el modal pide solo la cantidad deseada */
                <QtyOnlyBody />
              ) : (
                <p className="text-sm text-slate-400 text-center py-4">No se pudieron cargar las opciones</p>
              )}
            </div>
            {/* Footer: botones Salir / Agregar al carrito */}
            <div className="flex gap-2 px-4 pb-4">
              <button
                onClick={(e) => { e.preventDefault(); setVariantModal(false); }}
                className="flex-1 px-4 py-2.5 rounded-xl border border-slate-200 text-sm font-semibold text-slate-600 hover:bg-slate-50 transition-colors"
              >
                Salir
              </button>
              <button
                onClick={handleAddVariantToCart}
                disabled={modalAddDisabled}
                className="flex-1 px-4 py-2.5 rounded-xl bg-[#00873a] text-white text-sm font-bold hover:brightness-110 transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                {addingVariant ? (
                  <><span className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" /> Agregando...</>
                ) : (
                  <><Ico name="shopping_cart" /> Agregar al carrito</>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
      <div className={highlight
        ? `ph-card ph-list ${highlight.theme} p-4 flex flex-row gap-5`
        : "bg-white rounded-xl border border-[#bdcaba]/30 p-4 flex flex-row gap-5 shadow-[0px_4px_20px_rgba(15,23,42,0.05)] hover:shadow-[0px_8px_30px_rgba(15,23,42,0.08)] hover:-translate-y-0.5 transition-all duration-300"}>
        {/* Imagen grande */}
        <Link
          to={`/producto/${product.slug || product.id}`}
          className={`relative flex-shrink-0 w-40 h-40 rounded-2xl overflow-hidden border border-slate-100 ${highlight ? "ph-media" : ""}`}
          style={highlight ? undefined : { backgroundColor: "#ffffff" }}
        >
          {highlightOverlay}
          {img ? (
            <ProductImage src={img} size={320} alt={product.name} className="w-full h-full object-contain p-2" />
          ) : (
            <div className="w-full h-full flex items-center justify-center text-5xl text-slate-200"><Ico name="inventory_2" size="1em" /></div>
          )}
          {/* Mini-carrusel: flechas + puntitos para pasar las fotos sin entrar al producto */}
          <CarouselControls />
          {/* Badge % OFF — se muestra para minoristas (salePrice) o mayoristas (wholesaleSalePrice) */}
          {(() => {
            const isMay = customer?.type === "MAYORISTA";
            const hasSale = isMay
              ? product.wholesaleSalePrice && product.wholesalePrice && product.wholesaleSalePrice < product.wholesalePrice
              : product.salePrice && product.salePrice < product.price;
            if (!hasSale) return null;
            const pct = isMay
              ? Math.round((1 - product.wholesaleSalePrice / product.wholesalePrice) * 100)
              : Math.round((1 - product.salePrice / product.price) * 100);
            return (
              // Con la cinta de la tarjeta llamativa arriba a la izquierda, el % OFF baja
              <span className={`absolute ${highlight ? "bottom-2" : "top-2"} left-2 z-10 bg-red-500 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-md`}>
                {pct}% OFF
              </span>
            );
          })()}
          {/* Botón favorito */}
          <button
            onClick={(e) => { e.preventDefault(); toggle(product); }}
            title={isInWishlist(product.id) ? "Quitar de favoritos" : "Guardar en favoritos"}
            className="absolute top-2 right-2 z-10 w-7 h-7 flex items-center justify-center rounded-full bg-white/90 backdrop-blur-sm shadow hover:bg-white transition-colors"
          >
            {isInWishlist(product.id)
              ? <svg className="w-4 h-4 text-red-500" fill="currentColor" viewBox="0 0 24 24"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
              : <svg className="w-4 h-4 text-slate-400" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"/></svg>}
          </button>
        </Link>

        {/* Info — ocupa todo el espacio restante */}
        <div className={`flex-1 flex flex-col justify-between min-w-0 py-1 ${highlight ? "ph-body" : ""}`}>
          {highlight?.key === "uniqueDeal" && <BodyFire />}
          {/* Arriba: nombre + categoría + descripción */}
          <div>
            {product.categories?.[0] && (
              <p className="text-xs font-medium text-[#006b2c] uppercase tracking-wide mb-1">{product.categories[0].name}</p>
            )}
            <Link to={`/producto/${product.slug || product.id}`}>
              <h3 className="font-bold text-[#0b1c30] text-base leading-snug line-clamp-2 hover:text-[#006b2c] transition-colors">{product.name}</h3>
            </Link>
            {product.description && (
              <p className="text-sm text-slate-400 mt-1.5 line-clamp-2 leading-relaxed">{stripHtml(product.description)}</p>
            )}
          </div>

          {/* Abajo: precio + botón. min-w-0 en el contenedor de precio para que no fuerce overflow en mobile */}
          <div className="flex items-end justify-between gap-2 sm:gap-4 mt-3">
            <div className={`min-w-0 flex-1 ${highlight ? "ph-price" : ""}`}>
              {/* priceHidden: producto solo mayoristas visto por alguien que no lo es (el backend no
                  manda precios). Sin botón de agregar: la ficha ofrece entrar o pedir la cuenta. */}
              {product.priceHidden ? (
                <span className="text-sm font-semibold text-[#565e74]">Precio exclusivo mayoristas</span>
              ) : customer?.type === "MAYORISTA" && product.wholesalePrice ? (
                product.wholesaleSalePrice && product.wholesaleSalePrice < product.wholesalePrice ? (
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="text-xs sm:text-sm text-slate-400 line-through">{formatPrice(product.wholesalePrice)}</span>
                    <span className="font-bold text-green-700 text-base sm:text-xl">{formatPrice(product.wholesaleSalePrice)}</span>
                    <span className="text-[10px] font-bold bg-red-500 text-white px-1.5 py-0.5 rounded-md">
                      {Math.round((1 - product.wholesaleSalePrice / product.wholesalePrice) * 100)}% OFF
                    </span>
                    <span className="text-xs text-green-600 font-medium w-full">mayorista</span>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="font-bold text-green-700 text-base sm:text-xl">{formatPrice(product.wholesalePrice)}</span>
                    <span className="text-xs text-green-600 font-medium">mayorista</span>
                  </div>
                )
              ) : product.salePrice && product.salePrice < product.price ? (
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-xs sm:text-sm text-slate-400 line-through">{formatPrice(product.price)}</span>
                  <span className="font-bold text-red-600 text-base sm:text-xl">{formatPrice(product.salePrice)}</span>
                  <span className="text-[10px] font-bold bg-red-500 text-white px-1.5 py-0.5 rounded-md">
                    {Math.round((1 - product.salePrice / product.price) * 100)}% OFF
                  </span>
                </div>
              ) : (
                <span className="font-bold text-slate-900 text-base sm:text-xl">{formatPrice(product.price)}</span>
              )}
              {!outOfStock && product.stock != null && product.stock > 0 && !product.stockUnlimited && product.stock <= 5 && (
                <p className="text-xs text-amber-500 font-medium mt-0.5"><Ico name="warning" /> Últimas {product.stock} unidades</p>
              )}
            </div>

            {/* Botón agregar — más compacto en mobile para no romper el layout */}
            <div className="flex-shrink-0">
              {product.priceHidden ? null : outOfStock ? (
                <span className="text-xs sm:text-sm text-[#565e74] font-medium">Sin stock</span>
              ) : (
                // Antes, sin sesión este botón decía "Iniciar sesión": ahora se compra sin cuenta
                <button
                  onClick={handleAddToCart}
                  aria-label={ctaAria}
                  className={highlight
                    ? "ph-cta px-4 sm:px-6 py-2.5 text-sm sm:text-base rounded-[12px] transition-all whitespace-nowrap"
                    : "px-3 sm:px-5 py-2 bg-[#00873a] text-white text-xs sm:text-sm font-semibold rounded-[10px] hover:brightness-110 transition-all whitespace-nowrap"}
                >
                  {highlight ? highlight.cta : "+ Agregar"}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      </>
    );
  }

  return (
    <>
    {/* Modal: selección de variantes directo desde la card */}
    {variantModal && (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
        onClick={(e) => { e.preventDefault(); setVariantModal(false); }}
      >
        <div
          className="bg-white rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header con imagen y nombre */}
          <div className="flex items-center gap-3 p-4 border-b border-slate-100">
            {product.images?.[0] ? (
              <ProductImage
                src={product.images[0]}
                size={128}
                alt={product.name}
                className="w-16 h-16 object-cover rounded-xl flex-shrink-0 border border-slate-100"
              />
            ) : (
              <div className="w-16 h-16 rounded-xl bg-slate-100 flex items-center justify-center text-2xl flex-shrink-0"><Ico name="inventory_2" size="1em" /></div>
            )}
            <div className="flex-1 min-w-0">
              <Link
                to={`/producto/${product.slug || product.id}`}
                onClick={() => setVariantModal(false)}
                className="font-bold text-[#0b1c30] text-sm leading-tight line-clamp-2 hover:text-[#006b2c] transition-colors"
              >
                {product.name}
              </Link>
              <p className="text-xs text-slate-400 mt-0.5">{hasActiveVariants ? "Elegí las opciones para agregar al carrito" : "Elegí la cantidad para agregar al carrito"}</p>
            </div>
            <button
              onClick={(e) => { e.preventDefault(); setVariantModal(false); }}
              className="flex-shrink-0 text-slate-400 hover:text-slate-600 transition-colors p-1"
            >
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* Cuerpo: selectores de atributos */}
          <div className="p-4 space-y-4">
            {loadingProduct ? (
              <div className="flex items-center justify-center py-8">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" />
              </div>
            ) : modalHasAttrs ? (
              <>
                {/* Aviso de descuentos por cantidad — arriba de las variantes */}
                {(() => {
                  const tiers = isMayorista ? fullProduct?.wholesalePriceTiers : fullProduct?.priceTiers;
                  const hasTiers = Array.isArray(tiers) && tiers.length > 0;
                  if (!hasTiers) return null;
                  return (
                    <div className="bg-blue-50 border border-blue-200 rounded-xl px-3 py-2.5 flex items-center justify-between gap-3">
                      <p className="text-xs text-blue-700 font-medium leading-snug">
                        <Ico name="savings" /> Este producto tiene mejores precios llevando cantidad
                      </p>
                      <Link
                        to={`/producto/${product.slug || product.id}`}
                        onClick={() => setVariantModal(false)}
                        className="text-xs font-semibold text-blue-600 hover:text-blue-800 whitespace-nowrap underline underline-offset-2 transition-colors flex-shrink-0"
                      >
                        Ver publicación →
                      </Link>
                    </div>
                  );
                })()}

                {fullProduct.attributes.map((attr) => (
                  <div key={attr.id}>
                    <p className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-2">
                      {attr.name}
                      {selectedAttrs[attr.name] && (
                        <span className="ml-2 text-blue-600 normal-case font-semibold">{selectedAttrs[attr.name]}</span>
                      )}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {attr.values
                        // Mismo filtro que el otro bloque del modal (más arriba en este archivo):
                        // solo valores que tengan al menos una variante VISIBLE para este cliente.
                        // Acá faltaba, así que este modal listaba todos los valores del atributo
                        // aunque ninguno tuviera variante comprable para el cliente.
                        .filter((v) => (fullProduct.variants || []).some((pv) => {
                          const combo = Array.isArray(pv.combination)
                            ? pv.combination
                            : (typeof pv.combination === "string" ? JSON.parse(pv.combination) : null);
                          return combo?.some((c) => c.name === attr.name && c.value === v.value);
                        }))
                        .map((v) => {
                        const isSelected = selectedAttrs[attr.name] === v.value;
                        const relevantVariants = (fullProduct.variants || []).filter((pv) => {
                          const combo = Array.isArray(pv.combination)
                            ? pv.combination
                            : (typeof pv.combination === "string" ? JSON.parse(pv.combination) : null);
                          return combo?.some((c) => c.name === attr.name && c.value === v.value);
                        });
                        const soldOut = relevantVariants.length > 0 &&
                          relevantVariants.every((pv) => !pv.stockUnlimited && pv.stock === 0);
                        return (
                          <button
                            key={v.id}
                            type="button"
                            onClick={(e) => {
                              e.preventDefault();
                              if (!soldOut) setSelectedAttrs((prev) => ({ ...prev, [attr.name]: v.value }));
                            }}
                            className={`px-3 py-1.5 rounded-lg text-sm font-medium border-2 transition-all ${
                              isSelected
                                ? "border-blue-600 bg-blue-50 text-blue-700"
                                : soldOut
                                  ? "border-slate-100 bg-slate-50 text-slate-300 cursor-not-allowed line-through"
                                  : "border-slate-200 hover:border-blue-400 text-slate-700"
                            }`}
                          >
                            {v.value}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
                {!allAttrsSelected && (
                  <p className="text-xs text-amber-600 font-medium"><Ico name="warning" /> Seleccioná todas las opciones para continuar</p>
                )}
                {allAttrsSelected && activeVariant && !activeVariant.stockUnlimited && activeVariant.stock === 0 && (
                  <p className="text-xs text-red-500 font-medium">✕ Esta combinación no tiene stock</p>
                )}
                {/* Selector de cantidad */}
                <div className="flex items-center gap-3 pt-1">
                  <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">Cantidad</span>
                  <div className="flex items-center border border-slate-200 rounded-xl overflow-hidden">
                    <button
                      type="button"
                      onClick={(e) => { e.preventDefault(); setVariantQty((q) => Math.max(1, q - 1)); }}
                      className="px-3 py-1.5 text-slate-600 hover:bg-slate-100 font-bold text-base transition-colors"
                    >−</button>
                    <span className="px-4 py-1.5 text-sm font-semibold text-slate-800 min-w-[2.5rem] text-center">{variantQty}</span>
                    <button
                      type="button"
                      onClick={incVariantQty}
                      className="px-3 py-1.5 text-slate-600 hover:bg-slate-100 font-bold text-base transition-colors"
                    >+</button>
                  </div>
                  {variantStockHint}
                </div>
                {/* Precio de la variante elegida + subtotal según cantidad */}
                <ModalPriceInfo />
              </>
            ) : fullProduct ? (
              /* Producto SIN variantes: el modal pide solo la cantidad deseada */
              <QtyOnlyBody />
            ) : (
              <p className="text-sm text-slate-400 text-center py-4">No se pudieron cargar las opciones</p>
            )}
          </div>

          {/* Footer: botones */}
          <div className="flex gap-2 px-4 pb-4">
            <button
              onClick={(e) => { e.preventDefault(); setVariantModal(false); }}
              className="flex-1 px-4 py-2.5 rounded-xl border border-slate-200 text-sm font-semibold text-slate-600 hover:bg-slate-50 transition-colors"
            >
              Salir
            </button>
            <button
              onClick={handleAddVariantToCart}
              disabled={modalAddDisabled}
              className="flex-1 px-4 py-2.5 rounded-xl bg-[#00873a] text-white text-sm font-bold hover:brightness-110 transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              {addingVariant ? (
                <><span className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" /> Agregando...</>
              ) : (
                <><Ico name="shopping_cart" /> Agregar al carrito</>
              )}
            </button>
          </div>
        </div>
      </div>
    )}
    <Link
      to={`/producto/${product.slug || product.id}`}
      className={highlight
        ? `ph-card ph-grid ${highlight.theme} group flex flex-col`
        : "bg-white rounded-xl border border-[#bdcaba]/30 overflow-hidden shadow-[0px_4px_20px_rgba(15,23,42,0.05)] hover:shadow-[0px_8px_30px_rgba(15,23,42,0.1)] hover:-translate-y-1 transition-all duration-300 group flex flex-col"}
    >
      {/* Imagen */}
      <div className={`relative aspect-square overflow-hidden ${highlight ? "ph-media" : "bg-[#eff4ff]"}`}>
        {/* Tarjeta llamativa: cinta con el motivo + iconitos de los otros tildes */}
        {highlightOverlay}
        {img ? (
          <>
            {/* Sin fondo borroso — bg-white del contenedor cubre el espacio vacío */}
            {/^(blob|data):/.test(img) ? (
              // Miniatura del admin al crear un producto: la foto todavía no está subida (URL local
              // del archivo elegido), getImageUrl no la entiende
              <img src={img} alt={product.name} className="relative w-full h-full object-contain" />
            ) : (
              <ProductImage
                src={img}
                size={400}
                alt={product.name}
                // group-hover:scale-105 removido — la animación pasa al card (hover:-translate-y-1) por pedido del usuario
                className="relative w-full h-full object-contain"
              />
            )}
          </>
        ) : (
          <div className="w-full h-full flex items-center justify-center text-5xl text-slate-300">
            <Ico name="inventory_2" size="1em" />
          </div>
        )}

        {/* Mini-carrusel: flechas + puntitos para pasar las fotos sin entrar al producto */}
        <CarouselControls />

        {/* Botón favorito */}
        <button
          onClick={(e) => { e.preventDefault(); toggle(product); }}
          title={isInWishlist(product.id) ? "Quitar de favoritos" : "Guardar en favoritos"}
          className="absolute top-2 right-2 z-10 w-8 h-8 flex items-center justify-center rounded-full bg-white shadow-md hover:bg-red-50 hover:scale-110 transition-all duration-150"
        >
          {isInWishlist(product.id) ? (
            <svg className="w-4 h-4 text-red-500" fill="currentColor" viewBox="0 0 24 24">
              <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>
            </svg>
          ) : (
            <svg className="w-4 h-4 text-slate-500" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"/>
            </svg>
          )}
        </button>

        {/* Badge destacado (en la tarjeta llamativa lo reemplaza la cinta) */}
        {product.featured && !highlight && (
          <span className="absolute top-2 left-2 bg-blue-600 text-white text-xs font-semibold px-2 py-1 rounded-full">
            Destacado
          </span>
        )}

        {/* Badge más vendido — icono fuego con tooltip "Más vendidos" */}
        {product.hotSeller && !highlight && (
          <span
            className="absolute top-10 right-2 text-xl cursor-default group/fire"
            title="Más vendidos"
          >
            <Ico name="local_fire_department" size="1.1em" />
            <span className="absolute -bottom-7 right-0 bg-slate-800 text-white text-[10px] font-semibold px-2 py-1 rounded-lg whitespace-nowrap opacity-0 group-hover/fire:opacity-100 transition-opacity pointer-events-none">
              Más vendidos
            </span>
          </span>
        )}

        {/* Badge sin stock */}
        {outOfStock && (
          <div className="absolute inset-0 bg-black/40 flex items-center justify-center">
            <span className="bg-white text-slate-800 text-sm font-bold px-3 py-1 rounded-full">
              {product.stock === 0 ? "Sin stock" : "Máximo en carrito"}
            </span>
          </div>
        )}
      </div>

      {/* Info (ph-body: en la tarjeta llamativa, textos claros sobre el fondo de color) */}
      <div className={`p-4 flex flex-col flex-1 ${highlight ? "ph-body" : ""}`}>
        {highlight?.key === "uniqueDeal" && <BodyFire />}
        {/* El espacio que sobra cuando otra tarjeta de la fila es más alta lo toma el contenedor, no el
            título. Antes: <h3 className="... mb-2 flex-1 line-clamp-2"> — al estirarse el h3, asomaba
            un pedazo del tercer renglón del nombre debajo de los "...". */}
        <div className="flex-1 mb-2">
          <h3 className="font-semibold text-slate-800 text-sm leading-tight line-clamp-2">
            {product.name}
          </h3>
        </div>
        {/* "Últimas unidades" va ANTES del bloque precio+botón para que el botón siempre quede al fondo */}
        {!hasVariants && !product.stockUnlimited && product.stock > 0 && product.stock <= 5 && (
          <p className="text-xs text-orange-500 font-medium mb-2">
            <Ico name="warning" /> Últimas {product.stock} unidades
          </p>
        )}
        {/* Bloque precio + botón APILADO verticalmente.
            Antes estaba en flex-row (precio izq / botón der) y en cards angostas (iPad Pro
            con 4 columnas) el precio se truncaba o se montaba sobre el botón.
            Ahora: precio ocupa todo el ancho con FitText (autoshrink) y el botón va abajo full width. */}
        <div className="flex flex-col gap-2">
          {/* Precio: ocupa todo el ancho del card y se achica si no entra */}
          <div className={`flex flex-col min-w-0 ${highlight ? "ph-price" : ""}`}>
            {/* priceHidden: ver el comentario del mismo caso en la vista de lista */}
            {product.priceHidden ? (
              <span className="text-sm font-semibold text-[#565e74]">Precio exclusivo mayoristas</span>
            ) : customer?.type === "MAYORISTA" && product.wholesalePrice ? (
              product.wholesaleSalePrice && product.wholesaleSalePrice < product.wholesalePrice ? (
                <>
                  <span className="text-xs text-slate-400 line-through">{formatPrice(product.wholesalePrice)}</span>
                  <FitText max={18} min={12} className="font-bold text-green-700">{formatPrice(product.wholesaleSalePrice)}</FitText>
                  <span className="text-[10px] font-bold bg-red-500 text-white px-1.5 py-0.5 rounded-md self-center">
                    {Math.round((1 - product.wholesaleSalePrice / product.wholesalePrice) * 100)}% OFF
                  </span>
                  <span className="text-xs text-green-600 font-semibold">mayorista</span>
                </>
              ) : (
                <>
                  <FitText max={18} min={12} className="font-bold text-green-700">{formatPrice(product.wholesalePrice)}</FitText>
                  <span className="text-xs text-green-600 font-semibold">mayorista</span>
                </>
              )
            ) : product.salePrice && product.salePrice < product.price ? (
              <>
                <span className="text-xs text-slate-400 line-through">{formatPrice(product.price)}</span>
                <FitText max={18} min={12} className="font-bold text-red-600">{formatPrice(product.salePrice)}</FitText>
                <span className="text-[10px] font-bold bg-red-500 text-white px-1.5 py-0.5 rounded-md self-center">
                  {Math.round((1 - product.salePrice / product.price) * 100)}% OFF
                </span>
              </>
            ) : (
              <FitText max={18} min={12} className="font-bold text-slate-900">{formatPrice(product.price)}</FitText>
            )}
          </div>
          {/* Botón ocupa todo el ancho, así nunca compite por espacio con el precio */}
          {/* Antes, sin sesión este botón decía "Iniciar sesión": ahora se compra sin cuenta */}
          {product.priceHidden ? null : (
            <button
              onClick={handleAddToCart}
              disabled={outOfStock}
              className={highlight
                ? "ph-cta w-full py-2.5 text-sm sm:text-base rounded-[12px] transition-all flex items-center justify-center gap-1.5"
                : "w-full py-2 bg-[#00873a] text-white text-xs sm:text-sm font-semibold rounded-[10px] hover:brightness-110 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-1.5"}
              aria-label={ctaAria}
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">add_shopping_cart</span>
              {/* Tarjeta llamativa: texto que invita ("¡Lo quiero!"); si ya está todo el stock en el carrito, lo dice */}
              {ctaText}
            </button>
          )}
        </div>
      </div>
    </Link>
    </>
  );
}
