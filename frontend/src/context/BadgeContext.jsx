import { createContext, useContext, useState, useEffect, useCallback } from "react";
import { ordersApi } from "../services/api";

// mercadoLibre: preguntas, mensajes y reclamos de Mercado Libre sin contestar (09/12/2026); mercadoLibreError: no se
// pudo consultar (el menú muestra "!" en vez de nada)
const BadgeContext = createContext({
  badges: { cotizaciones: 0, devoluciones: 0, clientes: 0, solicitudesMayorista: 0, ordenesPendientes: 0, mercadoLibre: 0, mercadoLibreError: false },
  fetchBadges: () => {},
  decrementBadge: () => {},
});

export function BadgeProvider({ children }) {
  const [badges, setBadges] = useState({
    cotizaciones: 0, devoluciones: 0, clientes: 0, solicitudesMayorista: 0, ordenesPendientes: 0, mercadoLibre: 0, mercadoLibreError: false,
  });

  const fetchBadges = useCallback(() => {
    ordersApi.getBadgeCounts()
      .then((res) => { if (res.data && typeof res.data === "object") setBadges(res.data); })
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetchBadges();
    const interval = setInterval(fetchBadges, 60000);
    return () => clearInterval(interval);
  }, [fetchBadges]);

  // Decrementa un contador localmente de forma instantánea
  const decrementBadge = useCallback((key) => {
    setBadges((prev) => ({ ...prev, [key]: Math.max(0, (prev[key] || 0) - 1) }));
  }, []);

  return (
    <BadgeContext.Provider value={{ badges, fetchBadges, decrementBadge }}>
      {children}
    </BadgeContext.Provider>
  );
}

export const useBadges = () => useContext(BadgeContext);
