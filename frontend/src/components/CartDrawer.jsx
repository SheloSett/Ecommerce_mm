import { useNavigate, Link } from "react-router-dom";
import { useCart } from "../context/CartContext";
import { useCustomerAuth } from "../context/CustomerAuthContext";
import { useSiteConfig } from "../context/SiteConfigContext";
import { getImageUrl } from "../services/api";
import { formatPrice } from "../utils/formatPrice";
// Fotos de producto al tamaño justo y con carga diferida (ver components/ProductImage.jsx)
import ProductImage from "./ProductImage";
// Descuento por monto (Black Friday): el descuento y el "Sumá $X y llevás 10% off"
// Antes: import { useCartPromos } — ahora con el estado, para avisar si no se pudieron leer (01/12/2026)
import { useCartPromosState } from "../hooks/useCartPromos";
import { cartPromoSummary, promoLinesFromCart } from "../utils/cartPromo";
import CartPromoNotice from "./CartPromoNotice";
// Tope de cantidad de cada línea (ver utils/cartLineStock.js)
import { quantityCap, cappedQuantity, atQuantityCap } from "../utils/cartLineStock";

// Drawer lateral del carrito de compras
export default function CartDrawer({ open, onClose }) {
  // Antes: const { items, totalPrice, removeItem, updateQuantity } = useCart();
  // loaded/loadError/reload (01/12/2026): un carrito que no se pudo cargar no se muestra como "vacío"
  const { items, totalPrice, removeItem, updateQuantity, loaded, loadError, reload } = useCart();
  const { customer, loadingCustomer } = useCustomerAuth();
  const { mayoristaMinimoCompra } = useSiteConfig();
  const isMayorista = customer?.type === "MAYORISTA";
  // Totales por moneda — mismo criterio que Cart.jsx y el Checkout: totalPrice suma pesos y dólares
  // en el mismo número, así que en un carrito mixto no representa nada y no se puede mostrar solo.
  const hasUsd   = items.some((i) => i.currency === "USD");
  const totalArs = items.filter((i) => (i.currency || "ARS") !== "USD").reduce((s, i) => s + i.price * i.quantity, 0);
  const totalUsd = items.filter((i) => i.currency === "USD").reduce((s, i) => s + i.price * i.quantity, 0);

  // Mínimo mayorista: solo existe en pesos. Con algún ítem en dólares no se exige (mismo criterio
  // que Cart.jsx y createOrder). Apagar minimoActivo también destraba el botón de checkout.
  // Antes: const minimoActivo = isMayorista && mayoristaMinimoCompra > 0;
  const minimoActivo = isMayorista && mayoristaMinimoCompra > 0 && !hasUsd;
  // Antes: const llegaAlMinimo = totalPrice >= mayoristaMinimoCompra;  (mezclaba monedas)
  const llegaAlMinimo = totalArs >= mayoristaMinimoCompra;
  const progreso = minimoActivo ? Math.min(100, (totalArs / mayoristaMinimoCompra) * 100) : 100;
  // Descuento por monto: se mide con los pesos, igual que el servidor (ver utils/cartPromo.js)
  // Antes: cartPromoSummary(useCartPromos(), totalArs, ...). Ahora con las líneas: una promo de algunos
  // productos mide solo esos (ver utils/cartPromo.js).
  // Antes: cartPromoSummary(useCartPromos(), ...). Si no se pudieron leer las promos, se avisa (promosError).
  const { promos, error: promosError, reload: reloadPromos } = useCartPromosState();
  const promoInfo = cartPromoSummary(promos, promoLinesFromCart(items), isMayorista ? "MAYORISTA" : "MINORISTA");
  const navigate = useNavigate();
  // Todavía no llegó el carrito de esta sesión: "cargando", no "vacío" (01/12/2026)
  const cartPending = loadingCustomer || !loaded;

  const handleCheckout = () => {
    onClose();
    navigate("/checkout");
  };

  return (
    <>
      {/* Overlay */}
      {open && (
        <div
          className="fixed inset-0 bg-black/50 z-50 backdrop-blur-sm"
          onClick={onClose}
        />
      )}

      {/* Panel del carrito */}
      <div
        className={`fixed top-0 right-0 h-full w-full max-w-md bg-[#f8f9ff] z-50 shadow-2xl transform transition-transform duration-300 ease-in-out flex flex-col ${
          open ? "translate-x-0" : "translate-x-full"
        }`}
      >
        {/* ── Header oscuro (mismo color que navbar) ── */}
        <div className="flex items-center justify-between px-5 py-4 bg-[#0F172A] flex-shrink-0">
          <div className="flex items-center gap-3">
            <span className="material-symbols-outlined text-[#7ffc97]">shopping_cart</span>
            <h2 className="text-base font-bold text-white">Mi carrito</h2>
            {items.length > 0 && (
              <span className="bg-[#00873a] text-[#f7fff2] text-xs font-bold px-2.5 py-0.5 rounded-full">
                {items.length}
              </span>
            )}
          </div>
          <button
            onClick={onClose}
            className="text-white/60 hover:text-white transition-colors p-1 rounded-lg hover:bg-white/10"
            aria-label="Cerrar carrito"
          >
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>

        {/* ── Lista de items ── */}
        <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3">
          {/* Hay productos pero el último pedido del carrito falló: puede estar desactualizado (01/12/2026) */}
          {items.length > 0 && loadError && (
            <p className="flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <span className="material-symbols-outlined text-[16px]">cloud_off</span>
              <span>
                No pudimos actualizar tu carrito.{" "}
                <button onClick={reload} className="font-semibold underline underline-offset-2">Reintentar</button>
              </span>
            </p>
          )}
          {/* Antes: {items.length === 0 ? ( ...vacío ) : ( ...lista )} — un carrito que todavía no llegó o que
              no se pudo cargar se mostraba como "Tu carrito está vacío" (01/12/2026) */}
          {items.length === 0 && cartPending ? (
            <div className="flex justify-center items-center h-full py-20" aria-busy="true">
              <div className="w-8 h-8 border-4 border-[#00873a] border-t-transparent rounded-full animate-spin" />
            </div>
          ) : items.length === 0 && loadError ? (
            <div className="flex flex-col items-center justify-center h-full py-20 text-center text-[#565e74]">
              <span className="material-symbols-outlined text-[64px] text-[#bdcaba] mb-4">cloud_off</span>
              <p className="text-base font-semibold text-[#0b1c30] mb-1">No pudimos cargar tu carrito</p>
              <p className="text-sm text-[#565e74] mb-6">Revisá tu conexión y probá de nuevo.</p>
              <button
                onClick={reload}
                className="flex items-center gap-2 px-5 py-2.5 bg-[#00873a] text-white font-semibold rounded-[10px] hover:opacity-90 transition-all text-sm"
              >
                <span className="material-symbols-outlined text-[18px]">refresh</span>
                Reintentar
              </button>
            </div>
          ) : items.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full py-20 text-[#565e74]">
              <span className="material-symbols-outlined text-[64px] text-[#bdcaba] mb-4">
                shopping_cart
              </span>
              <p className="text-base font-semibold text-[#0b1c30] mb-1">Tu carrito está vacío</p>
              <p className="text-sm text-[#565e74] mb-6">Explorá el catálogo para agregar productos</p>
              <Link
                to="/catalogo"
                onClick={onClose}
                className="flex items-center gap-2 px-5 py-2.5 bg-[#00873a] text-white font-semibold rounded-[10px] hover:opacity-90 transition-all text-sm"
              >
                <span className="material-symbols-outlined text-[18px]">store</span>
                Ver catálogo
              </Link>
            </div>
          ) : (
            items.map((item) => {
              const img = item.images?.[0];
              return (
                <div
                  key={item.id}
                  className="bg-white rounded-xl border border-[#bdcaba]/30 p-3 flex gap-3 shadow-[0px_2px_10px_rgba(15,23,42,0.04)]"
                >
                  {/* Imagen */}
                  <div className="w-16 h-16 rounded-lg overflow-hidden bg-[#dce9ff] flex-shrink-0">
                    {img ? (
                      <ProductImage
                        src={img}
                        size={128}
                        alt={item.name}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-xl">📦</div>
                    )}
                  </div>

                  {/* Info */}
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-[#0b1c30] text-sm truncate leading-tight">
                      {item.name}
                    </p>
                    {item.variantLabel && (
                      <span className="inline-block mt-0.5 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#dbe1ff] text-[#00174b]">
                        {item.variantLabel}
                      </span>
                    )}
                    {/* Cuál no tiene stock (26/11/2026), para saber qué sacar: si no, el aviso de abajo no decía cuál */}
                    {item.outOfStock && (
                      <span className="inline-block mt-0.5 ml-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-red-100 text-red-700">
                        Sin stock
                      </span>
                    )}
                    <p className="text-[#006b2c] font-bold text-sm mt-1">
                      {formatPrice(item.price, item.currency)}
                      {/* Precio actualizado desde que lo agregó (ver CartContext): se tacha el
                          anterior al lado en vez de un badge, para no romper el alto de la fila. */}
                      {item.priceChanged && (
                        <span className="ml-1.5 text-[11px] font-semibold text-[#565e74] line-through">
                          {formatPrice(item.previousPrice, item.currency)}
                        </span>
                      )}
                    </p>

                    {/* Controles de cantidad + eliminar */}
                    <div className="flex items-center gap-2 mt-2">
                      <button
                        onClick={() => updateQuantity(item.cartItemId, item.quantity - 1)}
                        className="w-7 h-7 rounded-full bg-[#dce9ff] hover:bg-[#bdcaba]/50 flex items-center justify-center text-sm font-bold text-[#0b1c30] transition-colors"
                      >
                        −
                      </button>
                      <input
                        type="number"
                        min={1}
                        // Tope de la línea (ver utils/cartLineStock.js). Antes: max/Math.min con item.stock, que
                        // en una variante era el stock del padre (0): escribir una cantidad mandaba 0 y el
                        // servidor borraba la línea (01/12/2026).
                        // Antes: max={!isMayorista && item.stock !== -1 ? item.stock : undefined}
                        max={quantityCap(item, isMayorista) ?? undefined}
                        value={item.quantity}
                        onChange={(e) => {
                          const qty = cappedQuantity(e.target.value, item, isMayorista);
                          if (qty != null && qty !== item.quantity) updateQuantity(item.cartItemId, qty);
                        }}
                        className="w-10 text-center text-sm font-bold text-[#0b1c30] border border-[#bdcaba]/50 rounded-lg py-0.5 bg-[#f8f9ff] focus:outline-none focus:ring-2 focus:ring-[#00873a]/30"
                      />
                      <button
                        onClick={() => updateQuantity(item.cartItemId, item.quantity + 1)}
                        // Mayoristas no tienen límite de stock — pueden pedir más del disponible (cotización)
                        // disabled={item.stock !== -1 && item.quantity >= item.stock}  // BUGFIX: limitaba a mayoristas
                        // Antes: disabled={!isMayorista && item.stock !== -1 && item.quantity >= item.stock}
                        disabled={atQuantityCap(item, isMayorista)}
                        className="w-7 h-7 rounded-full bg-[#dce9ff] hover:bg-[#bdcaba]/50 flex items-center justify-center text-sm font-bold text-[#0b1c30] transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                      >
                        +
                      </button>
                      <button
                        onClick={() => removeItem(item.cartItemId)}
                        className="ml-auto text-[#565e74] hover:text-red-500 transition-colors p-1 rounded-lg hover:bg-red-50"
                        title="Eliminar"
                      >
                        <span className="material-symbols-outlined text-[18px]">delete</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* ── Footer con total y checkout ── */}
        {items.length > 0 && (
          <div className="flex-shrink-0 bg-white border-t border-[#bdcaba]/30 px-5 py-5 space-y-4">
            {/* Indicador de mínimo mayorista */}
            {minimoActivo && (
              <div className="space-y-2">
                <div className="flex justify-between text-xs font-semibold">
                  <span className={llegaAlMinimo ? "text-[#006b2c]" : "text-amber-600"}>
                    {llegaAlMinimo
                      ? "✓ Mínimo de compra alcanzado"
                      : `Faltan ${formatPrice(mayoristaMinimoCompra - totalArs)} para el mínimo`}
                  </span>
                  <span className="text-[#565e74]">{formatPrice(mayoristaMinimoCompra)}</span>
                </div>
                <div className="w-full h-1.5 bg-[#dce9ff] rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      llegaAlMinimo ? "bg-[#00873a]" : "bg-amber-400"
                    }`}
                    style={{ width: `${progreso}%` }}
                  />
                </div>
              </div>
            )}

            {/* Descuento por monto: cuánto falta para el próximo escalón */}
            <CartPromoNotice summary={promoInfo} />
            {/* No se pudieron leer las promos: el total puede no tener el descuento (01/12/2026) */}
            {promosError && (
              <p className="flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                <span className="material-symbols-outlined text-[16px]">sell</span>
                <span>
                  No pudimos verificar las promociones vigentes.{" "}
                  <button onClick={reloadPromos} className="font-semibold underline underline-offset-2">Reintentar</button>
                </span>
              </p>
            )}

            {/* Total — Antes: siempre formatPrice(totalPrice), que en un carrito mixto mostraba
                la suma de pesos y dólares con símbolo de pesos. */}
            {hasUsd ? (
              <div className="space-y-1">
                {totalArs > 0 && (
                  <div className="flex justify-between items-center text-sm">
                    <span className="text-[#565e74] font-medium">Subtotal ARS</span>
                    <span className="font-bold text-[#0b1c30]">{formatPrice(totalArs)}</span>
                  </div>
                )}
                {promoInfo.discount > 0 && (
                  <div className="flex justify-between items-center text-sm text-[#006b2c] font-semibold">
                    <span>{promoInfo.promo.name} ({promoInfo.percent}%)</span>
                    <span>−{formatPrice(promoInfo.discount)}</span>
                  </div>
                )}
                <div className="flex justify-between items-center text-sm">
                  <span className="text-[#565e74] font-medium">Subtotal USD</span>
                  <span className="font-bold text-[#0b1c30]">{formatPrice(totalUsd, "USD")}</span>
                </div>
                <div className="flex justify-between items-center pt-1 border-t border-[#bdcaba]/30">
                  <span className="text-[#565e74] font-medium text-sm">Total</span>
                  <span className="text-base font-bold text-[#006b2c]">A convenir</span>
                </div>
              </div>
            ) : (
              <>
                {promoInfo.discount > 0 && (
                  <div className="flex justify-between items-center text-sm text-[#006b2c] font-semibold">
                    <span>{promoInfo.promo.name} ({promoInfo.percent}%)</span>
                    <span>−{formatPrice(promoInfo.discount)}</span>
                  </div>
                )}
                <div className="flex justify-between items-center">
                  <span className="text-[#565e74] font-medium text-sm">Total</span>
                  {/* Antes: {formatPrice(totalPrice)} — ahora con el descuento por monto ya restado */}
                  <span className="text-xl font-bold text-[#0b1c30]">{formatPrice(totalPrice - promoInfo.discount)}</span>
                </div>
              </>
            )}

            {/* Ver carrito completo */}
            <Link
              to="/carrito"
              onClick={onClose}
              className="w-full py-2.5 border border-[#bdcaba] text-[#0b1c30] font-semibold rounded-[10px] hover:bg-[#dce9ff]/30 transition-all flex items-center justify-center gap-2 text-sm"
            >
              <span className="material-symbols-outlined text-[18px]">open_in_full</span>
              Ver carrito completo
            </Link>

            {/* Con productos sin stock no se puede pagar (26/11/2026). Antes el carrito grande desactivaba el
                botón pero este no: el cliente iba al checkout, el checkout lo devolvía al carrito ("tenés
                productos sin stock") y volvía a intentar desde acá: en Analíticas → Recorrido se vio un
                Carrito ⇄ Checkout repetido. Ahora avisa acá y el botón queda desactivado, igual que en el carrito. */}
            {items.some((i) => i.outOfStock) && (
              <p className="flex items-start gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                <span className="material-symbols-outlined text-[16px]">warning</span>
                Tenés productos sin stock. Sacalos del carrito para poder finalizar la compra.
              </p>
            )}

            {/* Botón checkout */}
            <button
              onClick={handleCheckout}
              // Antes: disabled={minimoActivo && !llegaAlMinimo}
              disabled={(minimoActivo && !llegaAlMinimo) || items.some((i) => i.outOfStock)}
              className="w-full py-3.5 bg-[#00873a] text-white font-bold rounded-[10px] hover:brightness-110 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              <span className="material-symbols-outlined text-[20px]">shopping_bag</span>
              Finalizar compra
            </button>
          </div>
        )}
      </div>
    </>
  );
}
