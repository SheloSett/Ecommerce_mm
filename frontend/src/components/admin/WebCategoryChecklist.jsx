import { flattenTree } from "../../utils/categoryTree";

// Las categorías de la web con casillas: se pueden elegir varias (como en la ficha del producto). Sacada del
// publicador el 18/12/2026 para usarla también en «Crear en la web» (el dueño: «no deja seleccionar múltiples
// categorías»: ahí había un desplegable con una sola).
// tree: el árbol de categoriesApi.getAll(); value: los ids elegidos; status: "loading" | "ready" | "error".
export default function WebCategoryChecklist({ tree, value, onChange, status, onRetry, disabled = false }) {
  const chosen = (value || []).map(Number);
  return (
    <div>
      <div className="text-xs font-semibold text-slate-600">
        Categorías de la web
        {chosen.length > 0 && <span className="ml-1 font-normal text-blue-600">{chosen.length} elegida{chosen.length > 1 ? "s" : ""}</span>}
      </div>
      <div className="mt-1 rounded-xl border border-slate-300 bg-white max-h-44 overflow-y-auto divide-y divide-slate-100">
        {flattenTree(tree || []).map((c) => {
          const on = chosen.includes(Number(c.id));
          return (
            <label key={c.id} className="flex items-center gap-2 px-3 py-1.5 text-sm font-normal text-slate-700 cursor-pointer hover:bg-slate-50" style={{ paddingLeft: `${12 + c.depth * 16}px` }}>
              <input type="checkbox" checked={on} disabled={disabled} className="rounded border-slate-300"
                onChange={() => onChange(on ? chosen.filter((id) => id !== Number(c.id)) : [...chosen, Number(c.id)])} />
              {c.depth > 0 && <span className="text-blue-400">↳</span>}{c.name}
            </label>
          );
        })}
        {status === "loading" && <p className="px-3 py-2 text-xs text-slate-500">Cargando categorías…</p>}
        {status === "error" && (
          <p className="px-3 py-2 text-xs text-red-600">No se pudieron cargar las categorías{onRetry && <> · <button type="button" onClick={onRetry} className="font-semibold underline">Reintentar</button></>}</p>
        )}
        {status === "ready" && !(tree || []).length && <p className="px-3 py-2 text-xs text-slate-500">Todavía no hay categorías en la web.</p>}
      </div>
    </div>
  );
}
