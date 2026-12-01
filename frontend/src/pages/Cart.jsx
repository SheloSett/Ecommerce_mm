// Antes: { Link, useNavigate }. useLocation: el ?recordatorio=1 de los links de carrito abandonado (25/11/2026)
import { Link, useNavigate, useLocation } from "react-router-dom";
import Navbar from "../components/Navbar";
import Footer from "../components/Footer";
import { useCart } from "../context/CartContext";
import { useCustomerAuth } from "../context/CustomerAuthContext";
import { useSiteConfig } from "../context/SiteConfigContext";
import { getImageUrl } from "../services/api";
import { formatPrice } from "../utils/formatPrice";
// Fotos de producto al tamaño justo y con carga diferida (ver components/ProductImage.jsx)
import ProductImage from "../components/ProductImage";
// Descuento por monto (Black Friday): el descuento y el "Sumá $X y llevás 10% off"
// Antes: import { useCartPromos } — ahora con el estado, para avisar si no se pudieron leer (01/12/2026)
import { useCartPromosState } from "../hooks/useCartPromos";
import { cartPromoSummary, promoLinesFromCart } from "../utils/cartPromo";
import CartPromoNotice from "../components/CartPromoNotice";
// Tope de cantidad de cada línea (ver utils/cartLineStock.js)
import { quantityCap, cappedQuantity, atQuantityCap } from "../utils/cartLineStock";

export default function Cart() {
  // Antes: const { items, totalPrice, removeItem, updateQuantity } = useCart();
  // loaded/loadError/reload (01/12/2026): un carrito que no se pudo cargar no se muestra como "vacío"
  const { items, totalPrice, removeItem, updateQuantity, loaded, loadError, reload } = useCart();
  const { customer, loadingCustomer } = useCustomerAuth();
  const { mayoristaMinimoCompra } = useSiteConfig();
  const navigate = useNavigate();
  // Sin sesión iniciada (25/11/2026): el carrito guardado está en la cuenta del cliente, y quien abría el link
  // del recordatorio de carrito (email o WhatsApp) en otro navegador o en el celular lo veía vacío. Se le
  // ofrece iniciar sesión y volver acá (?volver=/carrito, ver utils/returnTo.js): al entrar, la tienda trae
  // el carrito guardado y le suma lo que tuviera como invitado (CartContext → mergeGuestCart).
  const location = useLocation();
  const fromReminder = new URLSearchParams(location.search).has("recordatorio");
  const loginToCart = `/login?volver=${encodeURIComponent("/carrito")}`;

  const isMayorista = customer?.type === "MAYORISTA";

  // Totales separados por moneda: totalPrice (del CartContext) es una suma cruda que no distingue
  // ARS de USD, así que en un carrito mixto muestra un número que no existe (AR$500 + USD 25 = 525).
  // No hay conversión automática en el sistema, así que se muestran los dos por separado.
  const hasUsd   = items.some((i) => i.currency === "USD");
  const totalArs = items.filter((i) => (i.currency || "ARS") !== "USD").reduce((s, i) => s + i.price * i.quantity, 0);
  const totalUsd = items.filter((i) => i.currency === "USD").reduce((s, i) => s + i.price * i.quantity, 0);

  // El mínimo de compra mayorista está configurado SOLO en pesos. Si el carrito tiene algún ítem en
  // dólares NO se exige: no hay mínimo en USD contra el cual medir esa parte, y pedirlo solo sobre
  // la parte en pesos trabaría a un mayorista que gasta mucho pero en dólares. Se lo deja comprar.
  // Al apagar minimoActivo desaparecen el indicador de progreso Y el bloqueo del botón de checkout.
  // Antes: const minimoActivo = isMayorista && mayoristaMinimoCompra > 0;
  const minimoActivo = isMayorista && mayoristaMinimoCompra > 0 && !hasUsd;
  // Antes: const llegaAlMinimo = totalPrice >= mayoristaMinimoCompra;  (mezclaba monedas)
  const llegaAlMinimo = totalArs >= mayoristaMinimoCompra;
  const progreso = minimoActivo ? Math.min(100, (totalArs / mayoristaMinimoCompra) * 100) : 100;
  // Descuento por monto: se mide con los pesos, igual que el servidor (ver utils/cartPromo.js)
  // Antes: cartPromoSummary(useCartPromos(), totalArs, ...). Ahora con las líneas: una promo de algunos
  // productos mide solo esos (ver utils/cartPromo.js).
  // Antes: cartPromoSummary(useCartPromos(), ...). Si no se pudieron leer las promos, se avisa (promosError)
  // en vez de mostrar el total sin descuento como si no hubiera ninguna (01/12/2026).
  const { promos, error: promosError, reload: reloadPromos } = useCartPromosState();
  const promoInfo = cartPromoSummary(promos, promoLinesFromCart(items), isMayorista ? "MAYORISTA" : "MINORISTA");
  // Todavía no llegó el carrito de esta sesión: se muestra "cargando", no "vacío"
  const cartPending = loadingCustomer || !loaded;

  const totalItems = items.reduce((s, i) => s + i.quantity, 0);
  // Hay items sin stock = no se puede finalizar la compra
  const hasOutOfStock = items.some((i) => i.outOfStock);

  return (
    <div className="storefront min-h-screen flex flex-col bg-[#f8f9ff]">
      <Navbar />

      <main className="flex-1 max-w-[1280px] mx-auto w-full px-6 py-12">

        {/* ── Encabezado ── */}
        <div className="flex flex-col gap-2 mb-8">
          <button
            onClick={() => navigate(-1)}
            className="flex items-center gap-2 text-[#006b2c] font-semibold hover:underline underline-offset-4 w-fit text-sm"
          >
            <span className="material-symbols-outlined text-[20px]">arrow_back</span>
            Seguir comprando
          </button>
          <h1 className="text-4xl font-bold text-[#0b1c30] tracking-tight">Mi carrito</h1>
          {items.length > 0 && (
            <p className="text-[#565e74]">
              {totalItems} {totalItems === 1 ? "producto" : "productos"} seleccionados
            </p>
          )}
        </div>

        {/* Vino del recordatorio de carrito sin sesión iniciada: su carrito está en la cuenta (25/11/2026) */}
        {!customer && fromReminder && (
          <div className="mb-8 flex flex-col sm:flex-row sm:items-center gap-4 rounded-[14px] border border-[#00873a]/30 bg-[#00873a]/10 px-5 py-4">
            <span className="material-symbols-outlined text-[32px] text-[#00873a]">shopping_cart_checkout</span>
            <div className="flex-1">
              <p className="font-bold text-[#0b1c30]">Tu carrito está guardado en tu cuenta</p>
              <p className="text-sm text-[#565e74]">Iniciá sesión para verlo y terminar la compra. Te traemos de vuelta acá.</p>
            </div>
            <Link
              to={loginToCart}
              className="flex items-center justify-center gap-2 px-6 py-3 bg-[#00873a] text-white font-bold rounded-[10px] hover:brightness-110 transition-all"
            >
              <span className="material-symbols-outlined text-[20px]">login</span>
              Iniciar sesión
            </Link>
          </div>
        )}

        {/* Hay productos en pantalla pero el último pedido del carrito falló: puede estar desactualizado (01/12/2026) */}
        {items.length > 0 && loadError && <CartLoadErrorNotice onRetry={reload} compact />}

        {/* Antes: {items.length === 0 ? ( ...vacío ) : ( ...lista )}. Un carrito que todavía no llegó o que
            no se pudo cargar se mostraba como "Tu carrito está vacío" (01/12/2026). */}
        {items.length === 0 && cartPending ? (
          <div className="flex justify-center py-32" aria-busy="true">
            <div className="w-8 h-8 border-4 border-[#00873a] border-t-transparent rounded-full animate-spin" />
          </div>
        ) : items.length === 0 && loadError ? (
          <CartLoadErrorNotice onRetry={reload} />
        ) : items.length === 0 ? (
          /* ── Carrito vacío ── */
          <div className="flex flex-col items-center justify-center py-32">
            <span className="material-symbols-outlined text-[80px] text-[#bdcaba] mb-6">
              shopping_cart
            </span>
            <p className="text-2xl font-bold text-[#0b1c30] mb-2">Tu carrito está vacío</p>
            <p className="text-[#565e74] mb-8">
              Agregá productos desde el catálogo para empezar.
            </p>
            {/* Sin sesión (25/11/2026): quizás dejó productos guardados en su cuenta desde otro dispositivo */}
            {!customer && !fromReminder && (
              <p className="text-sm text-[#565e74] -mt-4 mb-8 text-center">
                ¿Ya tenés cuenta?{" "}
                <Link to={loginToCart} className="font-semibold text-[#006b2c] underline underline-offset-4">Iniciá sesión</Link>{" "}
                para ver los productos que guardaste.
              </p>
            )}
            <Link
              to="/catalogo"
              className="flex items-center gap-2 px-8 py-3 bg-[#00873a] text-white font-bold rounded-[10px] hover:brightness-110 transition-all"
            >
              <span className="material-symbols-outlined text-[20px]">store</span>
              Ver catálogo
            </Link>
          </div>
        ) : (
          /* ── Layout principal: lista + sidebar ── */
          <div className="grid grid-cols-1 lg:grid-cols-[1fr_360px] gap-8 items-start">

            {/* ── Lista de productos ── */}
            <div className="space-y-4">
              {/* Cabecera de columnas — solo desktop */}
              <div className="hidden md:grid grid-cols-[80px_1fr_140px_130px_40px] gap-4 px-4 text-xs font-bold uppercase tracking-wider text-[#565e74]">
                <span />
                <span>Producto</span>
                <span className="text-center">Cantidad</span>
                <span className="text-right">Subtotal</span>
                <span />
              </div>

              {items.map((item) => {
                const img      = item.images?.[0];
                const subtotal = item.price * item.quantity;
                const isOut    = item.outOfStock;
                // item.price ya es el precio VIGENTE (lo recalcula el backend en cada lectura);
                // previousPrice es al que lo había agregado. Se avisa para que no se entere del
                // cambio recién cuando le llega el pedido — típico al terminar una campaña de ofertas.
                // Desde el 28/11/2026 el servidor solo manda previousPrice si el precio BAJÓ (pedido de la
                // clienta: si subió, el cliente ve solo el de hoy). priceUp queda siempre en false; se deja
                // por si algún carrito viejo en el navegador todavía trae un aumento.
                const priceUp  = item.priceChanged && item.price > item.previousPrice;
                return (
                  <div
                    key={item.cartItemId}
                    className={`bg-white rounded-xl p-4
                      grid grid-cols-[80px_1fr] md:grid-cols-[80px_1fr_140px_130px_40px] gap-4 items-center
                      shadow-[0px_4px_20px_rgba(15,23,42,0.05)]
                      hover:-translate-y-0.5 hover:shadow-[0px_8px_30px_rgba(15,23,42,0.08)]
                      transition-all duration-200
                      ${isOut
                        ? "border-2 border-red-300 bg-red-50/20"
                        : "border border-[#bdcaba]/30"
                      }`}
                  >
                    {/* Imagen */}
                    <div
                      className={`w-20 h-20 rounded-xl overflow-hidden bg-[#dce9ff] flex-shrink-0 ${
                        isOut ? "opacity-50" : ""
                      }`}
                    >
                      {img ? (
                        <ProductImage
                          src={img}
                          size={256}
                          alt={item.name}
                          className="w-full h-full object-contain"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-3xl">📦</div>
                      )}
                    </div>

                    {/* Info del producto */}
                    <div className="min-w-0">
                      <Link
                        to={`/producto/${item.slug || item.id}`}
                        className={`font-bold text-sm transition-colors line-clamp-2 leading-tight ${
                          isOut
                            ? "text-[#565e74]"
                            : "text-[#0b1c30] hover:text-[#006b2c]"
                        }`}
                      >
                        {item.name}
                      </Link>
                      {/* Badge "Sin stock" — excepción a la regla de ocultar productos sin stock,
                          porque el cliente lo agregó al carrito antes de que se agotara */}
                      {isOut && (
                        <div className="inline-flex items-center gap-1 mt-1 px-2 py-0.5 bg-red-100 text-red-700 text-[11px] font-bold rounded-full border border-red-200">
                          <span className="material-symbols-outlined text-[12px]">warning</span>
                          Sin stock disponible
                        </div>
                      )}
                      {/* Variante seleccionada — visible para cualquier cliente que la haya elegido.
                          Antes había un hard-code !isMayorista que ocultaba la variante a mayoristas; ahora se muestra
                          siempre que el item tenga variantLabel (los mayoristas también pueden elegir variantes). */}
                      {item.variantLabel && (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {item.variantLabel.split(" / ").map((v, vi) => (
                            <span
                              key={vi}
                              className={`inline-block text-[11px] font-semibold px-2 py-0.5 rounded-full ${
                                isOut
                                  ? "bg-slate-100 text-slate-400"
                                  : "bg-[#dbe1ff] text-[#00174b]"
                              }`}
                            >
                              {v}
                            </span>
                          ))}
                        </div>
                      )}
                      <p
                        className={`text-sm font-bold mt-1 ${
                          isOut ? "text-[#565e74]" : "text-[#006b2c]"
                        }`}
                      >
                        {formatPrice(item.price, item.currency)}{" "}
                        <span className="font-normal text-xs text-[#565e74]">c/u</span>
                      </p>
                      {/* Aviso de cambio de precio. No se muestra si el item ya está sin stock:
                          ahí el problema es otro y dos badges de alerta juntos confunden. */}
                      {item.priceChanged && !isOut && (
                        <div
                          className={`inline-flex items-center gap-1 mt-1 px-2 py-0.5 text-[11px] font-bold rounded-full border ${
                            priceUp
                              ? "bg-amber-50 text-amber-700 border-amber-200"
                              : "bg-emerald-50 text-emerald-700 border-emerald-200"
                          }`}
                        >
                          <span className="material-symbols-outlined text-[12px]">
                            {priceUp ? "trending_up" : "trending_down"}
                          </span>
                          {priceUp ? "Cambió de precio" : "¡Bajó de precio!"} — antes{" "}
                          <span className="line-through font-semibold">
                            {formatPrice(item.previousPrice, item.currency)}
                          </span>
                        </div>
                      )}
                      {/* Controles de cantidad en mobile */}
                      <div className="flex items-center gap-2 mt-3 md:hidden">
                        <QtyControls
                          item={item}
                          isMayorista={isMayorista}
                          updateQuantity={updateQuantity}
                        />
                        <button
                          onClick={() => removeItem(item.cartItemId)}
                          className="ml-auto text-[#565e74] hover:text-red-500 transition-colors p-1.5 hover:bg-red-50 rounded-lg"
                          title="Eliminar"
                        >
                          <span className="material-symbols-outlined text-[18px]">delete</span>
                        </button>
                      </div>
                    </div>

                    {/* Controles de cantidad — desktop */}
                    <div className="hidden md:flex justify-center">
                      <QtyControls
                        item={item}
                        isMayorista={isMayorista}
                        updateQuantity={updateQuantity}
                      />
                    </div>

                    {/* Subtotal — desktop */}
                    <div className="hidden md:flex justify-end">
                      <span className="font-extrabold text-[#0b1c30] text-base">
                        {formatPrice(subtotal, item.currency)}
                      </span>
                    </div>

                    {/* Eliminar — desktop */}
                    <div className="hidden md:flex justify-center">
                      <button
                        onClick={() => removeItem(item.cartItemId)}
                        className="p-1.5 text-[#565e74] hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                        title="Eliminar"
                      >
                        <span className="material-symbols-outlined text-[18px]">delete</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* ── Sidebar: resumen ── */}
            <div className="bg-white rounded-xl border border-[#bdcaba]/30 shadow-[0px_4px_20px_rgba(15,23,42,0.05)] p-6 space-y-5 sticky top-24">
              <p className="text-xs font-bold uppercase tracking-wider text-[#565e74]">
                Resumen del pedido
              </p>

              {/* Antes acá se mostraba formatPrice(totalPrice) en las dos filas: una suma cruda
                  de pesos y dólares formateada como pesos. Ahora, si el carrito mezcla monedas,
                  se listan los subtotales por separado (mismo criterio que el Checkout). */}
              <div className="space-y-2 text-sm text-[#565e74]">
                <div className="flex justify-between">
                  <span>
                    {totalItems} {totalItems === 1 ? "producto" : "productos"}
                  </span>
                  {hasUsd
                    ? <span className="font-semibold text-[#0b1c30]">—</span>
                    : <span className="font-semibold text-[#0b1c30]">{formatPrice(totalPrice)}</span>}
                </div>
                {hasUsd && (
                  <>
                    {totalArs > 0 && (
                      <div className="flex justify-between">
                        <span>Subtotal ARS</span>
                        <span className="font-semibold text-[#0b1c30]">{formatPrice(totalArs)}</span>
                      </div>
                    )}
                    <div className="flex justify-between">
                      <span>Subtotal USD</span>
                      <span className="font-semibold text-[#0b1c30]">{formatPrice(totalUsd, "USD")}</span>
                    </div>
                  </>
                )}
                {/* Descuento por monto (solo la parte en pesos) */}
                {promoInfo.discount > 0 && (
                  <div className="flex justify-between text-[#006b2c] font-semibold">
                    <span>{promoInfo.promo.name} ({promoInfo.percent}%)</span>
                    <span>−{formatPrice(promoInfo.discount)}</span>
                  </div>
                )}
              </div>

              <CartPromoNotice summary={promoInfo} />
              {/* No se pudieron leer las promos: el total de abajo puede no tener el descuento (01/12/2026) */}
              {promosError && <PromosErrorNotice onRetry={reloadPromos} />}

              <div className="border-t border-[#bdcaba]/30 pt-4 flex justify-between items-center">
                <span className="font-bold text-[#0b1c30]">Total</span>
                {hasUsd ? (
                  // Carrito mixto: no existe un "total" único sin convertir. El precio final se
                  // coordina con la tienda (el pedido sale como A convenir — ver Checkout).
                  <span className="text-base font-extrabold text-[#006b2c]">A convenir</span>
                ) : (
                  <span className="text-2xl font-extrabold text-[#0b1c30]">
                    {/* Antes: {formatPrice(totalPrice)} — ahora con el descuento por monto ya restado */}
                    {formatPrice(totalPrice - promoInfo.discount)}
                  </span>
                )}
              </div>

              {/* Indicador de mínimo mayorista */}
              {minimoActivo && (
                <div className="space-y-2">
                  <div className="flex justify-between text-xs font-semibold">
                    <span className={llegaAlMinimo ? "text-[#006b2c]" : "text-amber-600"}>
                      {llegaAlMinimo
                        ? "✓ Mínimo de compra alcanzado"
                        : `Faltan ${formatPrice(mayoristaMinimoCompra - totalArs)}`}
                    </span>
                    <span className="text-[#565e74]">{formatPrice(mayoristaMinimoCompra)}</span>
                  </div>
                  <div className="w-full h-2 bg-[#dce9ff] rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-500 ${
                        llegaAlMinimo ? "bg-[#00873a]" : "bg-amber-400"
                      }`}
                      style={{ width: `${progreso}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Aviso de items sin stock */}
              {hasOutOfStock && (
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl p-3 text-xs text-red-700">
                  <span className="material-symbols-outlined text-[16px] flex-shrink-0 mt-0.5">
                    warning
                  </span>
                  <span>
                    Tenés productos sin stock disponible. Eliminalos del carrito para poder
                    finalizar la compra.
                  </span>
                </div>
              )}

              {/* CTA Finalizar compra */}
              <button
                onClick={() => navigate("/checkout")}
                disabled={(minimoActivo && !llegaAlMinimo) || hasOutOfStock}
                className="w-full py-3.5 bg-[#00873a] text-white font-bold rounded-[10px] hover:brightness-110 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 text-base"
              >
                <span className="material-symbols-outlined text-[20px]">shopping_bag</span>
                Finalizar compra
              </button>

              {/* CTA Seguir comprando */}
              <Link
                to="/catalogo"
                className="flex items-center justify-center gap-2 w-full py-3 px-4 rounded-[10px] border border-[#bdcaba] text-[#0b1c30] font-semibold text-sm hover:bg-[#dce9ff]/30 transition-colors"
              >
                <span className="material-symbols-outlined text-[18px]">store</span>
                Ver más productos
              </Link>
            </div>
          </div>
        )}
      </main>

      <Footer />
    </div>
  );
}

// "No pudimos cargar tu carrito — Reintentar" (01/12/2026). compact: franja arriba de la lista, cuando hay
// productos en pantalla pero el último pedido falló.
function CartLoadErrorNotice({ onRetry, compact = false }) {
  if (compact) {
    return (
      <div className="mb-6 flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
        <span className="material-symbols-outlined text-[20px]">cloud_off</span>
        <span className="flex-1">No pudimos actualizar tu carrito: puede que algún precio o stock haya cambiado.</span>
        <button onClick={onRetry} className="font-semibold underline underline-offset-4">Reintentar</button>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center justify-center py-32 text-center">
      <span className="material-symbols-outlined text-[80px] text-[#bdcaba] mb-6">cloud_off</span>
      <p className="text-2xl font-bold text-[#0b1c30] mb-2">No pudimos cargar tu carrito</p>
      <p className="text-[#565e74] mb-8">Revisá tu conexión y probá de nuevo. Tus productos no se perdieron.</p>
      <button
        onClick={onRetry}
        className="flex items-center gap-2 px-8 py-3 bg-[#00873a] text-white font-bold rounded-[10px] hover:brightness-110 transition-all"
      >
        <span className="material-symbols-outlined text-[20px]">refresh</span>
        Reintentar
      </button>
    </div>
  );
}

// No se pudieron leer las promos por monto: el total puede no tener el descuento (01/12/2026)
function PromosErrorNotice({ onRetry }) {
  return (
    <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
      <span className="material-symbols-outlined text-[16px] flex-shrink-0 mt-0.5">sell</span>
      <span>
        No pudimos verificar las promociones vigentes: el total puede no incluir algún descuento.{" "}
        <button onClick={onRetry} className="font-semibold underline underline-offset-2">Reintentar</button>
      </span>
    </div>
  );
}

function QtyControls({ item, isMayorista, updateQuantity }) {
  // Tope de la línea (ver utils/cartLineStock.js). Antes: max/Math.min con item.stock, que en una variante
  // era el stock del padre (0): escribir una cantidad mandaba 0 y el servidor borraba la línea (01/12/2026).
  const cap = quantityCap(item, isMayorista);
  return (
    <div className="flex items-center gap-1">
      <button
        onClick={() => updateQuantity(item.cartItemId, item.quantity - 1)}
        className="w-8 h-8 rounded-full bg-[#dce9ff] hover:bg-[#bdcaba]/60 flex items-center justify-center font-bold text-[#0b1c30] text-lg leading-none transition-colors"
      >
        −
      </button>
      <input
        type="number"
        min={1}
        // Antes: max={!isMayorista && item.stock !== -1 ? item.stock : undefined}
        max={cap ?? undefined}
        value={item.quantity}
        onChange={(e) => {
          // Antes: Math.min(val, item.stock) — con stock 0 mandaba 0 (nunca más: ver cappedQuantity)
          const qty = cappedQuantity(e.target.value, item, isMayorista);
          if (qty != null && qty !== item.quantity) updateQuantity(item.cartItemId, qty);
        }}
        className="w-10 text-center text-sm font-bold text-[#0b1c30] border border-[#bdcaba]/50 rounded-lg py-1 bg-white focus:outline-none focus:ring-2 focus:ring-[#00873a]/30"
      />
      <button
        onClick={() => updateQuantity(item.cartItemId, item.quantity + 1)}
        // Antes: disabled={!isMayorista && item.stock !== -1 && item.quantity >= item.stock}
        disabled={atQuantityCap(item, isMayorista)}
        className="w-8 h-8 rounded-full bg-[#dce9ff] hover:bg-[#bdcaba]/60 flex items-center justify-center font-bold text-[#0b1c30] text-lg leading-none transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
      >
        +
      </button>
    </div>
  );
}

// TrashIcon SVG — comentado porque se reemplazó por Material Symbol "delete" que ya está cargado
// function TrashIcon() {
//   return (
//     <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
//       <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
//     </svg>
//   );
// }
