import { NavLink } from "react-router-dom";

export default function PublicadorNav() {
  return <nav aria-label="Navegación del publicador" className="flex flex-wrap gap-2">
    {[
      ["/admin/productos", "Productos de la tienda"],
      ["/admin/publicador", "Mis fichas"],
      ["/admin/publicador/mayoristas", "Catálogo de mayoristas"],
    ].map(([to, label]) => <NavLink key={to} to={to} end
      className={({ isActive }) => `rounded-xl border px-4 py-2.5 text-sm font-semibold ${isActive
        ? "border-emerald-600 bg-emerald-600 text-white"
        : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"}`}>
      {label}
    </NavLink>)}
  </nav>;
}
