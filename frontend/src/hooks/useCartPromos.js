// Promos de descuento por monto vigentes (Black Friday, etc.), para el carrito, el checkout y la venta
// manual del panel. Se piden una vez y se reusan entre pantallas por 5 minutos: el carrito lateral, la
// página del carrito y el checkout las usan todos, y no hace falta pedirlas en cada uno.
//
// Antes: "Si el pedido falla, la lista queda vacía: el carrito se ve como siempre y el servidor igual aplica
// la promo al crear el pedido." Y esa lista vacía (`.catch(() => [])`) quedaba guardada 5 minutos como si
// no hubiera promos: el checkout mostraba el total sin el descuento sin ningún aviso (01/12/2026). Ahora una
// falla no se guarda (el próximo que las pida las vuelve a pedir) y queda a la vista en `error`.
//
// Dos formas de usarlo:
//   useCartPromos()      → la lista de promos, como siempre (si falla, la última que se pudo leer o []).
//   useCartPromosState() → { promos, error, loading, reload }, para las pantallas que tienen que avisar
//                          "No pudimos verificar las promociones vigentes — Reintentar".
//                          useCartPromosState({ fresh: true }) las vuelve a pedir al montar (checkout).

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { cartPromosApi } from "../services/api";
import { storageGet } from "../utils/storage";

const TTL = 5 * 60 * 1000;
const NO_CACHE = { at: 0, promise: null, who: null };
let cache = NO_CACHE;

// Lo que ven todos los componentes que usan el hook: cuando una pantalla las vuelve a pedir, se enteran
// todas (antes cada una se quedaba con lo que leyó al montarse).
// loaded: ya hubo una respuesta (buena o mala). who: de qué sesión son las promos.
let snapshot = { promos: [], error: null, loading: false, loaded: false, who: null };
const listeners = new Set();
function setSnapshot(patch) {
  snapshot = { ...snapshot, ...patch };
  listeners.forEach((fn) => fn());
}
function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const getSnapshot = () => snapshot;

// who: con qué sesión se pidieron. Un mayorista que inicia sesión recibe otras promos que el visitante,
// así que al cambiar la sesión se vuelven a pedir sin esperar los 5 minutos.
const currentWho = () => `${storageGet("admin_token") || ""}|${storageGet("customer_token") || ""}`;

// force: pedirlas de nuevo aunque las guardadas sigan vigentes (el checkout, antes de que el cliente pague)
function loadPromos(force = false) {
  const who = currentWho();
  const fresh = cache.promise && Date.now() - cache.at <= TTL && cache.who === who;
  if (fresh && !force) return cache.promise;
  const entry = { at: Date.now(), who, promise: null };
  cache = entry;
  setSnapshot({ loading: true });
  entry.promise = cartPromosApi.getActive()
    .then((r) => {
      // Una respuesta que no es una lista no es "no hay promos": es un error
      if (!Array.isArray(r.data)) throw new Error("Respuesta inesperada del servidor de promociones");
      if (cache === entry) setSnapshot({ promos: r.data, error: null, loading: false, loaded: true, who });
      return r.data;
    })
    .catch((err) => {
      // Antes: .catch(() => []) guardado 5 minutos. Ahora no se guarda: el próximo pedido vuelve a intentar.
      if (cache === entry) {
        cache = NO_CACHE;
        // Quedan las últimas que se pudieron leer (si son de esta misma sesión), con el error a la vista
        setSnapshot({ error: err, loading: false, loaded: true, ...(snapshot.who === who ? {} : { promos: [], who }) });
      }
      throw err;
    });
  return entry.promise;
}

export function useCartPromosState({ fresh = false } = {}) {
  const state = useSyncExternalStore(subscribe, getSnapshot);
  useEffect(() => {
    loadPromos(fresh).catch(() => { /* queda en state.error */ });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const reload = useCallback(() => loadPromos(true).catch(() => { /* queda en state.error */ }), []);
  return {
    promos:  state.promos,
    error:   state.error,
    // Cargando también antes de la primera respuesta: así nadie toma la lista vacía inicial como "no hay"
    loading: state.loading || !state.loaded,
    reload,
  };
}

// Compatible con lo de antes: devuelve solo la lista (lo usan pantallas del panel).
export function useCartPromos() {
  return useCartPromosState().promos;
}
