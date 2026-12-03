const within = (path, base) => path === base || path.startsWith(base + "/");

// Algunas secciones tienen pantallas fuera de su prefijo: el publicador pertenece a Productos.
export function sectionActive(item, pathname) {
  if (item.path === "/admin") return pathname === item.path;
  return within(pathname, item.path) || !!item.subItems?.some((sub) => sub.href && within(pathname, sub.href));
}

export function subItemActive(item, sub, pathname, currentTab = "") {
  const match = (item.subItems || []).filter((s) => s.href && within(pathname, s.href))
    .sort((a, b) => b.href.length - a.href.length)[0];
  if (match) return sub.href === match.href;
  return !sub.href && pathname === item.path && currentTab === sub.tab;
}

export function catalogReturn(value) {
  const base = "/admin/publicador/mayoristas";
  return typeof value === "string" && (value === base || value.startsWith(base + "?")) ? value : base;
}
