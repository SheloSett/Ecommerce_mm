import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import Navbar from "../components/Navbar";
import Footer from "../components/Footer";
import SiteMeta from "../components/SiteMeta";
import ProductCard from "../components/ProductCard";
import { useWishlist } from "../context/WishlistContext";
import { useCustomerAuth } from "../context/CustomerAuthContext";

// FavoriteCard — comentada porque se reemplazó por ProductCard para tener un diseño
// consistente con el catálogo y el home (mismo componente, mismas cards).
// function FavoriteCard({ product }) { ... }

export default function Wishlist() {
  // Antes: const { wishlist, remove } = useWishlist();
  const { wishlist, remove, refresh, loading, loadError } = useWishlist();
  const navigate = useNavigate();

  // Al entrar se piden los productos de nuevo (01/12/2026): precio y stock de hoy. Antes las tarjetas se
  // dibujaban con lo cargado al iniciar sesión o, sin cuenta, con el producto guardado en el navegador el
  // día que se marcó (precio y stock de ese día). Sin cuenta ahora solo se guardan los ids.
  // checked: ya terminó la primera carga de esta página (antes de eso se muestra "cargando", no "no se pudo")
  const [checked, setChecked] = useState(false);
  const { loadingCustomer } = useCustomerAuth();
  useEffect(() => {
    if (loadingCustomer) return; // todavía no se sabe si hay sesión: se pediría la lista equivocada
    let alive = true;
    refresh().finally(() => { if (alive) setChecked(true); });
    return () => { alive = false; };
  }, [refresh, loadingCustomer]);

  // Auto-eliminar productos desactivados al cargar la lista.
  // No usamos p.stock: en productos con variantes ese campo del padre queda
  // siempre en 0 (el stock real vive en las variantes), así que "active" es
  // la única señal confiable — se mantiene sincronizada por syncProductVisibility
  // en el backend (variantes, edición de producto y órdenes).
  // Una vez por producto (autoRemoved): si el servidor no deja sacarlo, remove() ahora lo vuelve a poner y
  // avisa; sin esto se reintentaba en cada cambio de la lista.
  const autoRemoved = useRef(new Set());
  useEffect(() => {
    wishlist.forEach((p) => {
      // soldOut: agotado (se despublicó solo por falta de stock). No se borra: cuando vuelva el stock, vuelve a
      // verse. Antes también se borraba, y desde que los favoritos sin cuenta se piden frescos (01/12/2026)
      // eso los borraba del navegador para siempre.
      if (p.active === false && !p.soldOut && !autoRemoved.current.has(p.id)) {
        autoRemoved.current.add(p.id);
        remove(p.id);
      }
    });
  // Antes: [wishlist.length] — ahora la lista se reemplaza con los productos frescos sin cambiar el largo
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wishlist]);

  // Tarjetas: solo los que ya tienen los datos del producto (sin cuenta, al principio la lista es solo de ids)
  const cards = wishlist.filter((p) => p.name && p.active !== false);
  // Guardados que no se pudieron traer (sin contar los que no están disponibles: ocultos o agotados)
  // Antes: wishlist.length - wishlist.filter((p) => p.name).length
  const missing = wishlist.filter((p) => !p.name && !p.unavailable).length;

  return (
    <div className="storefront min-h-screen flex flex-col bg-[#f8f9ff]">
      <SiteMeta title="Mis favoritos | IGWT Store" description="Tus productos guardados en IGWT Store." />
      <Navbar />

      <main className="flex-grow max-w-[1280px] mx-auto w-full px-6 py-12">

        {/* Encabezado */}
        <div className="flex flex-col sm:flex-row sm:items-end justify-between mb-8 gap-4">
          <div>
            <h1 className="text-3xl font-bold text-[#0b1c30] tracking-tight">Mis favoritos</h1>
            <p className="text-[#565e74] mt-1 text-sm">
              {wishlist.length > 0
                ? `${wishlist.length} producto${wishlist.length !== 1 ? "s" : ""} guardado${wishlist.length !== 1 ? "s" : ""}`
                : "Guardá productos para comprarlos después"}
            </p>
          </div>
        </div>

        {/* Antes: {wishlist.length === 0 ? ( ...vacía ) : ( ...tarjetas )}. Ahora, antes de "vacía": cargando
            y "no se pudo cargar" (01/12/2026), que antes se veían como "Todavía no guardaste ningún producto". */}
        {cards.length === 0 && (loading || !checked) ? (
          <div className="flex justify-center py-28" aria-busy="true">
            <div className="w-8 h-8 border-4 border-[#00873a] border-t-transparent rounded-full animate-spin" />
          </div>
        ) : cards.length === 0 && (loadError || missing > 0) ? (
          <div className="flex flex-col items-center justify-center py-28 text-[#565e74] gap-4 text-center">
            <span className="material-symbols-outlined text-[80px] text-[#bdcaba]">cloud_off</span>
            <p className="text-xl font-semibold text-[#0b1c30]">No pudimos cargar tus favoritos</p>
            <p className="text-sm text-[#565e74]">Revisá tu conexión y probá de nuevo.</p>
            <button
              onClick={refresh}
              className="mt-2 flex items-center gap-2 px-6 py-3 bg-[#00873a] text-white font-bold rounded-[10px] hover:brightness-110 transition-all"
            >
              <span className="material-symbols-outlined text-[20px]">refresh</span>
              Reintentar
            </button>
          </div>
        ) : wishlist.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-28 text-[#565e74] gap-4">
            <span className="material-symbols-outlined text-[80px] text-[#bdcaba]">favorite</span>
            <p className="text-xl font-semibold text-[#0b1c30]">Todavía no guardaste ningún producto</p>
            <p className="text-sm text-[#565e74]">Hacé click en el corazón de cualquier producto para guardarlo acá.</p>
            <Link
              to="/catalogo"
              className="mt-2 flex items-center gap-2 px-6 py-3 bg-[#00873a] text-white font-bold rounded-[10px] hover:brightness-110 transition-all"
            >
              <span className="material-symbols-outlined text-[20px]">store</span>
              Ver catálogo
            </Link>
          </div>
        ) : (
          <>
            {/* Algunos no se pudieron traer (o se mostraron con datos viejos): se avisa (01/12/2026) */}
            {(loadError || missing > 0) && !loading && checked && (
              <div className="mb-6 flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                <span className="material-symbols-outlined text-[20px]">cloud_off</span>
                <span className="flex-1">
                  {missing > 0
                    ? `No pudimos cargar ${missing === 1 ? "1 de tus favoritos" : `${missing} de tus favoritos`}.`
                    : "No pudimos actualizar tus favoritos: algún precio o stock puede haber cambiado."}
                </span>
                <button onClick={refresh} className="font-semibold underline underline-offset-4">Reintentar</button>
              </div>
            )}
            {/* Grid de cards — mismo layout que el catálogo */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
              {/* Antes: wishlist.map(...) — ahora solo los que tienen los datos del producto (ver cards) */}
              {cards.map((p) => (
                <ProductCard key={p.id} product={p} />
              ))}
            </div>

            {/* Botón ir al catálogo */}
            <div className="mt-12 flex justify-center">
              <button
                onClick={() => navigate("/catalogo")}
                className="flex items-center gap-2 px-8 py-3 border border-[#bdcaba] text-[#0b1c30] font-semibold rounded-[10px] hover:bg-[#dce9ff]/30 transition-colors"
              >
                <span className="material-symbols-outlined text-[20px]">store</span>
                Ver más productos en el catálogo
              </button>
            </div>
          </>
        )}
      </main>

      <Footer />
    </div>
  );
}
