// Aviso de "no se pudo cargar" con botón Reintentar (01/12/2026).
// Regla del panel: si un pedido al servidor falla, la pantalla NO lo muestra como "no hay nada" (lista
// vacía, 0, valores por defecto) ni deja guardar lo que no se cargó de verdad. En vez del contenido va esto.
// - message: qué no se pudo cargar ("No se pudieron cargar los pedidos").
// - onRetry: vuelve a pedir; si no viene, no se muestra el botón.
// - compact: una línea chica (para dentro de una fila o un renglón de formulario).
export default function LoadErrorRetry({ message = "No se pudo cargar", detail, onRetry, compact = false, className = "" }) {
  if (compact) {
    return (
      <p className={`text-xs text-red-600 ${className}`} role="alert">
        {message}
        {onRetry && (
          <>
            {" · "}
            <button type="button" onClick={onRetry} className="font-semibold underline">Reintentar</button>
          </>
        )}
      </p>
    );
  }
  return (
    <div className={`rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 ${className}`} role="alert">
      <p className="font-semibold">⚠ {message}</p>
      {detail && <p className="mt-0.5 text-xs text-red-700">{detail}</p>}
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="mt-2 px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold hover:bg-red-700"
        >
          Reintentar
        </button>
      )}
    </div>
  );
}
