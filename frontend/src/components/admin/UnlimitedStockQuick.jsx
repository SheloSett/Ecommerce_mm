// Cuadro de stock de la edición rápida para un producto o variante ilimitado (∞): el botón Limitar y
// "Contar depósito" (se consigue del proveedor, 10/12/2026, ver utils/depotStock.js). Con el depósito
// contado la web lo sigue vendiendo igual que siempre; Mercado Libre recibe lo que hay + el colchón, y
// cuando se termina llega un WhatsApp a la tienda.
export default function UnlimitedStockQuick({ vals, onLimit, onCounted, onStock }) {
  const n = parseInt(vals?.stock, 10);
  const sinTener = vals?.counted && n < 0 ? -n : 0;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <input type="text" value="∞" readOnly className="w-20 px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-400 text-center text-sm cursor-not-allowed" />
        <button type="button" onClick={onLimit} className="text-xs text-blue-600 hover:underline whitespace-nowrap">Limitar</button>
      </div>
      <label
        className="flex items-center gap-1 text-[11px] text-slate-600 cursor-pointer whitespace-nowrap"
        title="Se consigue del proveedor: la web lo sigue vendiendo igual, pero se cuenta lo que hay en el depósito. Mercado Libre recibe eso + 10 y cuando se termina llega un WhatsApp."
      >
        <input type="checkbox" checked={Boolean(vals?.counted)} onChange={(e) => onCounted(e.target.checked)} className="w-3.5 h-3.5 accent-blue-600" />
        Contar depósito
      </label>
      {vals?.counted && (
        <div className="flex items-center gap-1">
          <span className="text-[10px] text-slate-500 w-6 shrink-0">Hay</span>
          <input
            type="number"
            value={vals.stock ?? ""}
            onChange={(e) => onStock(e.target.value)}
            placeholder="¿cuántos?"
            aria-label="Lo que hay en el depósito"
            className="w-20 px-2 py-1 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm text-center placeholder-slate-300"
          />
        </div>
      )}
      {sinTener > 0 && (
        <p className="text-[10px] text-amber-700 leading-tight max-w-[8rem]">
          {sinTener} vendido{sinTener === 1 ? "" : "s"} sin tener: hay que pedir{sinTener === 1 ? "lo" : "los"}
        </p>
      )}
    </div>
  );
}
