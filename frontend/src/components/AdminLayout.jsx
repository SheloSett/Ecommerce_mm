import { useState, useEffect } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { useBadges } from "../context/BadgeContext";
import toast from "react-hot-toast";
import { storageGet, storageSet } from "../utils/storage";

// Layout compartido para todas las páginas del panel de administración
export default function AdminLayout({ children, title }) {
  const { user, logout, isSuperAdmin } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // storageGet: con el almacenamiento bloqueado, localStorage directo tiraba acá y todo el panel moría
  const [darkMode, setDarkMode] = useState(
    () => storageGet("adminDark") === "1"
  );

  const toggleDark = () => {
    setDarkMode((prev) => {
      const next = !prev;
      storageSet("adminDark", next ? "1" : "0");
      return next;
    });
  };

  // Cierra el sidebar automáticamente al cambiar de ruta (navegación mobile)
  useEffect(() => {
    setSidebarOpen(false);
  }, [location.pathname, location.search]);

  const handleLogout = () => {
    logout();
    toast.success("Sesión cerrada");
    navigate("/admin/login");
  };

  const [searchParams] = useSearchParams();
  const currentTab = searchParams.get("tab") || "";

  const { badges } = useBadges();

  const hasPermission = (key) => isSuperAdmin || user?.permissions?.includes(key);
  // Preguntas, mensajes y reclamos de Mercado Libre sin contestar. "!" si no se pudo consultar: no mostrar nada
  // se leería como "no hay" (09/12/2026).
  const mlBadge = badges.mercadoLibre > 0 ? badges.mercadoLibre : badges.mercadoLibreError ? "!" : 0;
  // Quien ve las órdenes pero no los productos no tiene el menú Mercado Libre: las preguntas van en Órdenes.
  const mlInOrders = !hasPermission("productos");

  const allNavItems = [
    { path: "/admin",            label: "Dashboard",  icon: "📊", permission: "finanzas" },
    {
      path: "/admin/ordenes",
      label: "Órdenes",
      icon: "🛒",
      permission: "ordenes",
      // Cuando el sidebar está colapsado muestra la suma total de ambos contadores
      badge: badges.cotizaciones + badges.ordenesPendientes + (mlInOrders ? badges.mercadoLibre : 0),
      also: mlInOrders ? ["/admin/mercadolibre/preguntas"] : [],
      subItems: [
        { label: "Todos los pedidos", tab: "",             badge: badges.ordenesPendientes },
        // 09/12/2026: las ventas de Mercado Libre en su pestaña (antes iban mezcladas en Todos los pedidos)
        { label: "Ventas de Mercado Libre", tab: "mercadolibre" },
        { label: "Cotizaciones",      tab: "cotizaciones", badge: badges.cotizaciones },
        { label: "Etiquetas de envío", href: "/admin/ordenes/etiquetas" },
        ...(mlInOrders ? [{ label: "Preguntas de Mercado Libre", href: "/admin/mercadolibre/preguntas", badge: mlBadge }] : []),
      ],
    },
    {
      path: "/admin/clientes",
      label: "Clientes",
      icon: "👥",
      badge: badges.clientes + badges.solicitudesMayorista,
      permission: "clientes",
      subItems: [
        { label: "Lista de Clientes",      tab: "",          badge: badges.clientes },
        { label: "Solicitudes Mayorista",  tab: "mayorista", badge: badges.solicitudesMayorista },
        { label: "Carritos Activos",       tab: "carts" },
        // "Cambios de Email" se movió a Emails (abajo de Arrepentimiento)
      ],
    },
    {
      path: "/admin/productos",
      label: "Productos",
      icon: "📦",
      permission: "productos",
      except: ["/admin/productos/mercadolibre"], // eso es del menú Mercado Libre (abajo)
      subItems: [
        { label: "Todos los productos", tab: "" },
        // Comentado: el filtro "Sin stock" ya está accesible desde la vista
        // principal de productos (botón "Sin stock" arriba del listado), así
        // que tenerlo también en el sidebar es redundante.
        // { label: "Sin stock",           tab: "sinstock" },
        { label: "+ Nuevo producto",    href: "/admin/productos/nuevo" },
        { label: "🏷 Ofertas / Campañas", href: "/admin/productos/ofertas" },
        // Descuento por monto de compra (Black Friday): "desde $X, Y% off" sobre el total del carrito
        { label: "🎉 Descuento por monto", href: "/admin/productos/descuento-por-monto" },
        { label: "🖨 Generar Flyer o Excel", href: "/admin/productos/flyer" },
      ],
    },
    // Todo lo de Mercado Libre junto, debajo de Productos (pedido del dueño, 07/12/2026). Antes eran dos
    // renglones del submenú de Productos y la conexión estaba solo en Configuración.
    {
      path: "/admin/productos/mercadolibre",
      label: "Mercado Libre",
      icon: "🤝",
      permission: "productos",
      also: ["/admin/publicador", "/admin/mercadolibre/preguntas"],
      // Preguntas, mensajes y reclamos sin contestar (09/12/2026)
      badge: mlBadge,
      subItems: [
        { label: "Preguntas y mensajes", href: "/admin/mercadolibre/preguntas", badge: mlBadge },
        { label: "Vincular publicaciones", tab: "" },
        { label: "En la web y no en ML", tab: "faltan" },
        // El publicador de trastienda: fotos → Claude → web y Mercado Libre
        { label: "🤖 Publicar con IA (ML + web)", href: "/admin/publicador" },
        // Solo para quien puede entrar a Configuración
        ...(hasPermission("configuracion") ? [{ label: "⚙ Conexión y modo", href: "/admin/configuracion?seccion=mercadolibre" }] : []),
      ],
    },
    { path: "/admin/categorias", label: "Categorías", icon: "🏷️",  permission: "categorias" },

    { path: "/admin/metricas",   label: "Métricas",   icon: "📈",  permission: "metricas" },
    {
      path: "/admin/analiticas",
      label: "Analíticas",
      icon: "📉",
      permission: "analiticas",
      subItems: [
        { label: "Ventas",          tab: "" },
        { label: "Origen",          tab: "origen" },
        { label: "Embudo",          tab: "embudo" },
        { label: "Clientes",        tab: "clientes" },
        { label: "Stock",           tab: "stock" },
        { label: "Ofertas",         tab: "ofertas" },
        { label: "Búsquedas y vistas", tab: "interes" },
        { label: "Recorrido",       tab: "recorrido" }, // 26/11/2026: faltaba en el menú (la pestaña sí estaba)
        { label: "🟢 En vivo",       tab: "envivo" },
      ],
    },
    { path: "/admin/caja",         label: "Caja",            icon: "💰",  permission: "caja" },
    {
      path: "/admin/compras",
      label: "Compras",
      icon: "🛍️",
      permission: "compras",
      subItems: [
        { label: "Compras",     tab: "" },                          // → /admin/compras
        { label: "Proveedores", href: "/admin/compras/proveedores" },
      ],
    },
    { path: "/admin/cupones",      label: "Cupones",         icon: "🏷️", permission: "cupones" },
    // Comentado: "Descuento por monto" se movió adentro de Productos (al lado de Ofertas / Campañas), pedido
    // de la clienta el 23/11/2026. Antes era un ítem suelto con el permiso de los cupones:
    // { path: "/admin/descuento-por-monto", label: "Descuento por monto", icon: "🎉", permission: "cupones" },
    // Carrusel movido a Configuración → sección "Carrusel"
    { path: "/admin/devoluciones", label: "Arrepentimiento", icon: "↩️", badge: badges.devoluciones, permission: "devoluciones" },
    {
      path: "/admin/emails",
      label: "Emails y WhatsApp", // antes "Emails" (26/11/2026: también manda los avisos por WhatsApp)
      icon: "📧",
      permission: "emails",
      subItems: [
        { label: "✉️ Enviar email",       tab: "" },
        { label: "Avisos de campañas",   tab: "campanas" },
        { label: "Historial",            tab: "historial" },
        { label: "Cambios de email",     tab: "cambios" },
        { label: "Automáticos",          tab: "automaticos" },
        // WhatsApp de avisos por Evolution (25/11/2026): estado de la eSIM y qué avisa
        { label: "📱 WhatsApp",          tab: "whatsapp" },
      ],
    },

    // Usuarios movido a Configuración → sección "Usuarios"
  ];

  // Solo mostrar ítems que el usuario tiene permiso de ver
  const navItems = allNavItems.filter((item) => !item.permission || hasPermission(item.permission));

  const isActive = (path) =>
    path === "/admin" ? location.pathname === "/admin" : location.pathname.startsWith(path);

  // Apertura manual de submenús (flechita): guarda el override del usuario por path.
  // Sin override, el submenú se abre solo cuando la sección está activa (comportamiento original).
  const [openMenus, setOpenMenus] = useState({});
  // Un ítem del menú está activo en su ruta, salvo en las de `except`, y también en las de `also`.
  const under = (list) => (list || []).some((p) => location.pathname.startsWith(p));
  const itemActive = (item) => (isActive(item.path) && !under(item.except)) || under(item.also);
  const submenuOpen = (item) =>
    openMenus[item.path] !== undefined ? openMenus[item.path] : itemActive(item);
  const toggleSubmenu = (item) =>
    setOpenMenus((prev) => ({ ...prev, [item.path]: !submenuOpen(item) }));

  // Contenido del sidebar extraído para reutilizarlo (se renderiza igual en desktop y mobile)
  const sidebarContent = (
    <>
      {/* Logo */}
      <div className="px-6 h-16 border-b border-slate-800 flex items-center justify-between flex-shrink-0">
        <Link to="/" target="_blank" className="flex items-center gap-2 font-bold text-lg">
          <span className="text-blue-400">⚡</span>
          <span>IGWT Store</span>
        </Link>
        {/* Botón cerrar sidebar — solo visible en mobile */}
        <button
          onClick={() => setSidebarOpen(false)}
          className="lg:hidden text-slate-400 hover:text-white p-1 rounded-lg"
          aria-label="Cerrar menú"
        >
          ✕
        </button>
      </div>
      <p className="text-xs text-slate-500 px-6 pt-2 pb-1">Panel Admin</p>

      {/* Navegación */}
      <nav className="flex-1 px-4 py-4 space-y-1 overflow-y-auto">
        {navItems.map((item) => {
          const active = itemActive(item);
          return (
            <div key={item.path}>
              <Link
                to={item.path}
                // Pedido del cliente: tocar CUALQUIER parte del ítem padre (no solo la flechita)
                // cierra el submenú si está abierto (sin navegar). Si está cerrado, navega y se
                // abre como siempre (submenuOpen default = sección activa).
                onClick={(e) => {
                  if (item.subItems && submenuOpen(item)) {
                    e.preventDefault();
                    toggleSubmenu(item);
                  } else if (item.subItems) {
                    // Estaba cerrado (quizás por un override manual): navegar Y abrirlo.
                    setOpenMenus((prev) => ({ ...prev, [item.path]: true }));
                  }
                }}
                className={`flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm font-medium transition-colors ${
                  active
                    ? "bg-blue-600 text-white"
                    : "text-slate-400 hover:bg-slate-800 hover:text-white"
                }`}
              >
                <span>{item.icon}</span>
                <span className="flex-1">{item.label}</span>
                {(item.badge > 0 || item.badge === "!") && (
                  <span title={item.badge === "!" ? "No se pudo consultar: entrá para ver qué pasó" : undefined} className="ml-auto min-w-[20px] h-5 px-1.5 rounded-full bg-red-500 text-white text-xs font-bold flex items-center justify-center leading-none">
                    {item.badge > 99 ? "99+" : item.badge}
                  </span>
                )}
                {/* Flechita para abrir/cerrar el submenú a mano (solo ítems con subItems).
                    stopPropagation + preventDefault: que el click en la flecha NO navegue. */}
                {item.subItems && (
                  <button
                    type="button"
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleSubmenu(item); }}
                    className="p-0.5 rounded hover:bg-white/10 transition-colors"
                    aria-label={submenuOpen(item) ? "Cerrar submenú" : "Abrir submenú"}
                  >
                    <svg
                      className={`w-3.5 h-3.5 transition-transform duration-200 ${submenuOpen(item) ? "rotate-180" : ""}`}
                      fill="none" stroke="currentColor" viewBox="0 0 24 24"
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7" />
                    </svg>
                  </button>
                )}
              </Link>

              {/* Sub-ítems: se muestran si el usuario los abrió con la flechita, o (por defecto)
                  cuando el ítem padre está activo. Antes: {active && item.subItems && (...)} */}
              {item.subItems && submenuOpen(item) && (
                <div className="mt-1 ml-4 pl-4 border-l border-slate-700 space-y-0.5">
                  {item.subItems.map((sub) => {
                    // sub.href = ruta fija (ej: /admin/productos/nuevo)
                    // sub.tab  = filtro por ?tab= en la ruta padre
                    const to = sub.href
                      ? sub.href
                      : sub.tab ? `${item.path}?tab=${sub.tab}` : item.path;
                    // Con ruta propia (sub.href): activo en esa ruta. Por ?tab=: activo salvo que se esté en
                    // la ruta propia de otro subítem (en "Etiquetas de envío" no se marca "Todos los pedidos").
                    // Antes: const subActive = !sub.href && currentTab === sub.tab;
                    const enOtraRuta = item.subItems.some((o) => o.href && location.pathname.startsWith(o.href));
                    const subActive = sub.href ? location.pathname.startsWith(sub.href) : (!enOtraRuta && currentTab === sub.tab);
                    return (
                      <Link
                        key={sub.href || sub.tab}
                        to={to}
                        className={`flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium transition-colors ${
                          subActive
                            ? "bg-slate-700 text-white"
                            : "text-slate-400 hover:bg-slate-800 hover:text-white"
                        }`}
                      >
                        <span className="flex-1">{sub.label}</span>
                        {(sub.badge > 0 || sub.badge === "!") && (
                          <span title={sub.badge === "!" ? "No se pudo consultar: entrá para ver qué pasó" : undefined} className="min-w-[18px] h-4 px-1 rounded-full bg-red-500 text-white text-[10px] font-bold flex items-center justify-center leading-none">
                            {sub.badge > 99 ? "99+" : sub.badge}
                          </span>
                        )}
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </nav>

      {/* Configuracion + Usuario y logout */}
      <div className="px-4 py-4 border-t border-slate-800 space-y-1">
        {hasPermission("configuracion") && (
          <Link
            to="/admin/configuracion"
            className={`flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm font-medium transition-colors ${
              isActive("/admin/configuracion")
                ? "bg-blue-600 text-white"
                : "text-slate-400 hover:bg-slate-800 hover:text-white"
            }`}
          >
            <span>⚙️</span>
            Configuración
          </Link>
        )}
        {user?.name && (
          <p className="text-xs text-slate-300 px-4 mt-2 truncate font-medium">{user.name}</p>
        )}
        <p className="text-xs text-slate-500 px-4 mb-1 truncate">{user?.email}</p>
        <button
          onClick={handleLogout}
          className="w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm font-medium text-slate-400 hover:bg-slate-800 hover:text-white transition-colors"
        >
          <span>🚪</span>
          Cerrar sesión
        </button>
      </div>
    </>
  );

  // overflow-x-clip previene que cualquier hijo desborde el ancho de la pantalla en mobile.
  // Antes: overflow-x-hidden, que además dejaba sin efecto el sticky del encabezado de abajo.
  return (
    <div className={`min-h-screen flex overflow-x-clip ${darkMode ? "admin-dark bg-slate-950" : "bg-slate-100"}`}>
      {/* ── Sidebar desktop: siempre visible en lg+ ── */}
      <aside className="hidden lg:flex w-60 bg-slate-900 text-white flex-col fixed inset-y-0 left-0 z-30">
        {sidebarContent}
      </aside>

      {/* ── Sidebar mobile: overlay + drawer deslizable ── */}
      {/* Overlay oscuro que aparece detrás del drawer al abrir en mobile */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 bg-black/50 z-40 lg:hidden"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}
      {/* Drawer mobile: se desliza desde la izquierda */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-72 bg-slate-900 text-white flex flex-col transition-transform duration-300 lg:hidden ${
          sidebarOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        {sidebarContent}
      </aside>

      {/* ── Contenido principal ── */}
      {/* lg:ml-60 compensa el sidebar fijo en desktop; en mobile ocupa todo el ancho */}
      <div className="flex-1 lg:ml-60 min-w-0">
        {/* Header */}
        <header className={`px-4 sm:px-8 h-16 sticky top-0 z-20 flex items-center gap-3 border-b ${darkMode ? "bg-slate-900 border-slate-700" : "bg-white border-slate-200"}`}>
          <button
            onClick={() => setSidebarOpen(true)}
            className={`lg:hidden flex flex-col gap-1.5 p-1.5 rounded-lg shrink-0 ${darkMode ? "hover:bg-slate-700" : "hover:bg-slate-100"}`}
            aria-label="Abrir menú"
          >
            <span className={`block w-5 h-0.5 ${darkMode ? "bg-slate-300" : "bg-slate-700"}`} />
            <span className={`block w-5 h-0.5 ${darkMode ? "bg-slate-300" : "bg-slate-700"}`} />
            <span className={`block w-5 h-0.5 ${darkMode ? "bg-slate-300" : "bg-slate-700"}`} />
          </button>
          <h1 className={`text-lg sm:text-xl font-bold truncate flex-1 ${darkMode ? "text-slate-100" : "text-slate-800"}`}>{title}</h1>
          {/* Toggle tema oscuro */}
          <button
            onClick={toggleDark}
            title={darkMode ? "Cambiar a tema claro" : "Cambiar a tema oscuro"}
            className={`p-2 rounded-lg transition-colors text-lg ${darkMode ? "hover:bg-slate-700 text-yellow-300" : "hover:bg-slate-100 text-slate-500"}`}
          >
            {darkMode ? "☀️" : "🌙"}
          </button>
        </header>

        <main className="p-4 sm:p-8">{children}</main>
      </div>
    </div>
  );
}
