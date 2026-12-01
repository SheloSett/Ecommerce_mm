import { createContext, useContext, useState, useEffect, useCallback, useRef } from "react";
import toast from "react-hot-toast";
import { useCustomerAuth } from "./CustomerAuthContext";
import { wishlistApi, productsApi } from "../services/api";
import { storageSet, storageGetJSON } from "../utils/storage";
import { guestWishlistIds, guestWishlistToStore, mergeFreshWishlist } from "../utils/wishlistGuest";

const WishlistContext = createContext(null);
const STORAGE_KEY = "igwt_wishlist_guest";

// Lee la wishlist de invitado (localStorage). Si lo guardado no es una lista se descarta: cada tarjeta de
// producto llama a wishlist.some(), y sin una lista la pantalla entera se rompía con "Algo falló".
// Antes: const readGuest = () => storageGetJSON(STORAGE_KEY, Array.isArray) || [];  (productos enteros)
// Ahora se guardan solo los ids (ver utils/wishlistGuest.js) y la lista arranca con { id }: los datos del
// producto los trae refresh() desde el servidor (la página Favoritos lo llama al entrar). 01/12/2026.
const readGuestIds = () => guestWishlistIds(storageGetJSON(STORAGE_KEY, Array.isArray));
const readGuest = () => readGuestIds().map((id) => ({ id }));
const writeGuest = (list) => storageSet(STORAGE_KEY, JSON.stringify(guestWishlistToStore(list)));

// Los datos de un producto que se ven en la tarjeta. getById no trae _count ni hasVariants como el listado:
// se arman igual que en "Visto recientemente" (Home.jsx).
const cardProductOf = (data) => ({
  ...data,
  _count: data._count ?? { variants: (data.variants || []).length },
  ...(Array.isArray(data.attributes) && data.hasVariants === undefined ? { hasVariants: data.attributes.length > 0 } : {}),
});

export function WishlistProvider({ children }) {
  const { customer } = useCustomerAuth();
  // Arranca con lo del navegador (antes []): la página Favoritos pide los productos en su primer efecto, que
  // corre antes que los de este Provider, y con [] no encontraba nada que pedir.
  const [wishlist, setWishlist] = useState(readGuest);
  const [loading, setLoading] = useState(false);
  // El último pedido de la lista falló (01/12/2026). Antes: .catch(() => setWishlist([])) y el cliente
  // veía "Todavía no guardaste ningún producto" toda la sesión.
  const [loadError, setLoadError] = useState(false);

  // Copia de la lista para leerla dentro de los callbacks sin depender del render (deshacer al fallar)
  const wishlistRef = useRef(wishlist);
  wishlistRef.current = wishlist;
  // Cada carga lleva un número: la respuesta de una carga vieja no pisa a la nueva. Y la de otra sesión
  // (inició o cerró sesión mientras viajaba) tampoco: se compara con sessionRef.
  const loadSeq = useRef(0);
  const customerId = customer?.id ?? null;
  const sessionRef = useRef(customerId);
  sessionRef.current = customerId;
  const visibleFor = customer?.type === "MAYORISTA" ? "MAYORISTA" : "MINORISTA";

  // Trae la lista del servidor. Con cuenta: GET /wishlist. Sin cuenta: cada producto guardado por su id
  // (precio y stock de hoy; los que ya no existen se sacan). Si falla, queda lo que había y loadError.
  const refresh = useCallback(async () => {
    const seq = ++loadSeq.current;
    const current = () => seq === loadSeq.current && sessionRef.current === customerId;
    setLoading(true);
    try {
      if (customerId) {
        const res = await wishlistApi.getAll();
        if (!Array.isArray(res.data)) throw new Error("Respuesta inesperada");
        if (current()) { setWishlist(res.data); setLoadError(false); }
        return;
      }
      // Sin cuenta, lo guardado en el navegador manda (se escribe en cada cambio)
      const ids = readGuestIds();
      if (ids.length === 0) { if (current()) setLoadError(false); return; }
      const results = await Promise.allSettled(ids.map((id) => productsApi.getById(id, { visibleFor })));
      const fresh = new Map();
      const gone = new Set();
      let failed = false;
      results.forEach((r, i) => {
        if (r.status === "fulfilled" && r.value?.data?.id != null) fresh.set(ids[i], cardProductOf(r.value.data));
        // 404: el producto está oculto o se borró. Antes se sacaba del navegador para siempre (gone + writeGuest)
        // y un producto que el admin ocultó un rato desaparecía de los favoritos aunque volviera. Ahora queda
        // guardado y no se muestra (unavailable); si vuelve a publicarse, aparece de nuevo.
        else if (r.status === "rejected" && r.reason?.response?.status === 404) fresh.set(ids[i], { id: ids[i], unavailable: true });
        else failed = true;
      });
      if (!current()) return;
      // Con los ids guardados ahora (el cliente pudo tocar un corazón mientras se pedían)
      const next = mergeFreshWishlist(readGuestIds(), wishlistRef.current, fresh, gone);
      if (gone.size) writeGuest(next);
      setWishlist(next);
      setLoadError(failed);
    } catch (err) {
      console.error("Error al cargar favoritos:", err);
      if (current()) setLoadError(true);
    } finally {
      // La última carga apaga el "cargando" siempre (aunque su respuesta ya no sirva por cambio de sesión)
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [customerId, visibleFor]);

  // Carga inicial: si hay sesión, traer desde la API; si no, desde localStorage.
  // Antes dependía de [customer] (el objeto): ahora que los datos de la cuenta se refrescan desde el
  // servidor, cada refresco habría vuelto a pedir la lista. Depende del id.
  // Al montar sin sesión no hace nada: la lista ya arrancó con lo del navegador (y si la página Favoritos ya
  // pidió los productos, no se pisa).
  const firstRun = useRef(true);
  useEffect(() => {
    const first = firstRun.current;
    firstRun.current = false;
    if (first && !customerId) return;
    setLoadError(false);
    if (customerId) {
      setWishlist([]);
      refresh();
    } else {
      setWishlist(readGuest());
    }
  }, [customerId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Si la lista no se pudo cargar, se reintenta al volver a la pestaña (01/12/2026)
  useEffect(() => {
    if (!loadError) return;
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [loadError, refresh]);

  // Antes un efecto guardaba la lista en localStorage cada vez que cambiaba, sin cuenta. Al cerrar sesión
  // corría con la lista de la cuenta todavía en pantalla y la copiaba a los favoritos del navegador. Ahora se
  // guarda en el momento del cambio (toggle / remove / refresh), solo sin cuenta.

  const isInWishlist = useCallback(
    (id) => wishlist.some((p) => p.id === id),
    [wishlist]
  );

  const toggle = useCallback(
    async (product) => {
      const already = isInWishlist(product.id);

      if (customerId) {
        // Optimistic update
        setWishlist((prev) =>
          already ? prev.filter((p) => p.id !== product.id) : [...prev, product]
        );
        try {
          if (already) {
            await wishlistApi.remove(product.id);
          } else {
            await wishlistApi.add(product.id);
          }
        } catch (err) {
          console.error(err);
          toast.error(err.response?.data?.error || "No se pudo actualizar favoritos");
          // Revertir si falló
          setWishlist((prev) =>
            already
              ? (prev.some((p) => p.id === product.id) ? prev : [...prev, product])
              : prev.filter((p) => p.id !== product.id)
          );
        }
      } else {
        // Invitado: solo localStorage (ahora solo los ids, ver writeGuest)
        setWishlist((prev) => {
          const next = already ? prev.filter((p) => p.id !== product.id) : [...prev, product];
          writeGuest(next);
          return next;
        });
      }
    },
    [customerId, isInWishlist]
  );

  const remove = useCallback(
    async (id) => {
      const removed = wishlistRef.current.find((p) => p.id === id) || null;
      setWishlist((prev) => {
        const next = prev.filter((p) => p.id !== id);
        if (!customerId) writeGuest(next);
        return next;
      });
      if (customerId) {
        try { await wishlistApi.remove(id); }
        catch (err) {
          // Antes: console.error(err); /* el item ya no está en la UI, no revertimos */ — desaparecía de la
          // pantalla pero seguía guardado en el servidor y volvía en la próxima carga (01/12/2026).
          console.error(err);
          toast.error(err.response?.data?.error || "No se pudo quitar de favoritos. Probá de nuevo.");
          if (removed) setWishlist((prev) => (prev.some((p) => p.id === id) ? prev : [...prev, removed]));
        }
      }
    },
    [customerId]
  );

  // Antes: value={{ wishlist, toggle, remove, isInWishlist, loading }}. loadError y refresh: 01/12/2026.
  return (
    <WishlistContext.Provider value={{ wishlist, toggle, remove, isInWishlist, loading, loadError, refresh }}>
      {children}
    </WishlistContext.Provider>
  );
}

export const useWishlist = () => useContext(WishlistContext);
