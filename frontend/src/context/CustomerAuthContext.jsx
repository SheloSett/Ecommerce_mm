import { createContext, useContext, useState, useEffect, useCallback, useRef } from "react";
import { customersApi } from "../services/api";
import { storageGet, storageSet, storageRemove, storageGetJSON, isPlainObject } from "../utils/storage";

const CustomerAuthContext = createContext(null);

// Datos de la cuenta que se toman del servidor al refrescar (ver refreshCustomer). status solo si viene.
const FRESH_FIELDS = ["type", "status", "name", "email", "phone", "cuit", "documentType"];
// No se vuelve a preguntar al servidor más seguido que esto al volver a la pestaña
const REFRESH_MIN_MS = 30 * 1000;

export function CustomerAuthProvider({ children }) {
  const [customer, setCustomer] = useState(null);
  const [loadingCustomer, setLoadingCustomer] = useState(true);

  // Al montar, restaurar sesión de localStorage si existe. Antes: JSON.parse directo. Con el dato guardado
  // roto (o sin acceso al almacenamiento) tiraba acá, y como este Provider envuelve toda la tienda, ese
  // visitante veía "Algo falló" en todas las páginas hasta borrar los datos del sitio.
  useEffect(() => {
    const token = storageGet("customer_token");
    const saved = storageGetJSON("customer_user", isPlainObject);
    if (token && saved) {
      setCustomer(saved);
    } else if (token || storageGet("customer_user")) {
      // Sesión a medias o rota: se limpia y el cliente vuelve a entrar
      storageRemove("customer_token");
      storageRemove("customer_user");
    }
    setLoadingCustomer(false);
  }, []);

  // ── Refrescar el tipo y el estado de la cuenta (01/12/2026) ─────────────────────────────────────────────
  // Antes el cliente quedaba con los datos del momento del login (customer_user en el navegador) para
  // siempre: si el admin lo pasaba de minorista a mayorista (o al revés), la tienda le seguía mostrando el
  // checkout, los precios al agregar y las variantes del tipo viejo hasta que cerrara sesión. Ahora se le
  // pregunta al servidor (GET /customers/me) al restaurar la sesión y cada vez que vuelve a la pestaña.
  // Si falla (sin conexión, servidor caído) queda lo que había: no se cierra la sesión por eso. Un 401 (la
  // sesión ya no vale, por ejemplo porque el admin le cambió el tipo y el servidor invalidó el token) lo
  // maneja customerAuthApi como siempre: limpia la sesión y manda al login.
  const lastRefresh = useRef(0);
  const refreshing  = useRef(false);
  const refreshCustomer = useCallback(async () => {
    if (refreshing.current || !storageGet("customer_token")) return;
    refreshing.current = true;
    try {
      const res = await customersApi.getMe();
      const fresh = res.data;
      if (!isPlainObject(fresh) || fresh.id == null) return;
      setCustomer((prev) => {
        if (!prev || prev.id !== fresh.id) return prev; // cambió la sesión mientras viajaba
        const patch = {};
        for (const k of FRESH_FIELDS) if (fresh[k] !== undefined) patch[k] = fresh[k];
        if (!Object.keys(patch).some((k) => prev[k] !== patch[k])) return prev; // nada cambió: sin re-render
        const updated = { ...prev, ...patch };
        storageSet("customer_user", JSON.stringify(updated));
        return updated;
      });
    } catch {
      /* queda lo que había (ver arriba) */
    } finally {
      refreshing.current = false;
      lastRefresh.current = Date.now();
    }
  }, []);

  // Al restaurar la sesión (o al entrar con otra cuenta)
  useEffect(() => {
    if (!customer?.id) return;
    if (Date.now() - lastRefresh.current < REFRESH_MIN_MS) return; // recién inició sesión: los datos son de ahora
    refreshCustomer();
  }, [customer?.id, refreshCustomer]);

  // Al volver a la pestaña
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (!storageGet("customer_token")) return;
      if (Date.now() - lastRefresh.current < REFRESH_MIN_MS) return;
      refreshCustomer();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refreshCustomer]);

  const customerLogin = async (email, password) => {
    const res = await customersApi.login({ email, password });
    const { token, customer: customerData } = res.data;
    storageSet("customer_token", token);
    storageSet("customer_user", JSON.stringify(customerData));
    lastRefresh.current = Date.now(); // lo que respondió el login ya es lo de ahora
    setCustomer(customerData);
    return customerData;
  };

  const customerLogout = () => {
    storageRemove("customer_token");
    storageRemove("customer_user");
    setCustomer(null);
  };

  // Actualiza los datos del cliente en el estado y en localStorage sin cerrar sesión
  const updateCustomerData = (newData) => {
    const updated = { ...customer, ...newData };
    storageSet("customer_user", JSON.stringify(updated));
    setCustomer(updated);
  };

  // Actualiza datos Y token (necesario cuando cambia el email)
  const updateCustomerWithToken = (token, newData) => {
    storageSet("customer_token", token);
    updateCustomerData(newData);
  };

  // refreshCustomer: para que una pantalla pida los datos frescos antes de un paso decisivo (01/12/2026)
  return (
    <CustomerAuthContext.Provider value={{ customer, loadingCustomer, customerLogin, customerLogout, updateCustomerData, updateCustomerWithToken, refreshCustomer }}>
      {children}
    </CustomerAuthContext.Provider>
  );
}

export function useCustomerAuth() {
  const ctx = useContext(CustomerAuthContext);
  if (!ctx) throw new Error("useCustomerAuth debe usarse dentro de CustomerAuthProvider");
  return ctx;
}
