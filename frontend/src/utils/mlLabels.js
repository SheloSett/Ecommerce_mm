// Etiquetas de Mercado Libre en el panel (09/12/2026): bajar el .zip (el .txt para la térmica de 10x15 y el PDF
// con la hoja de control, como lo baja Mercado Libre) o abrir el PDF. Lo usan el detalle de una venta y la
// selección de varias en Órdenes (components/admin/MlSales.jsx, pages/admin/AdminOrders.jsx).

/** "etiquetas-mercadolibre-2026-12-09-1230.zip" (la hora para no pisar la descarga anterior). */
export function labelsFileName(now = new Date(), ext = "zip") {
  const p = (n) => String(n).padStart(2, "0");
  return `etiquetas-mercadolibre-${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.${ext}`;
}

/** Los números de venta elegidos que siguen en la lista y todavía se pueden imprimir (para limpiar la selección). */
export function keepPrintable(selected, sales, canPrint) {
  const ok = new Set((sales || []).filter((s) => canPrint(s)).map((s) => s.orderId));
  return (selected || []).filter((id) => ok.has(id));
}

/** El error que manda el servidor cuando se pidió un archivo (viene como Blob). */
export async function blobErrorText(err, fallback) {
  try { return JSON.parse(await err.response.data.text()).error || fallback; } catch { return fallback; }
}

/** Descarga un archivo que vino del servidor. */
export function saveBlob(data, filename, type) {
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/** Abre un PDF en otra pestaña. false si el navegador bloqueó la ventana. */
export function openPdf(data) {
  const url = URL.createObjectURL(new Blob([data], { type: "application/pdf" }));
  const w = window.open(url, "_blank");
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return !!w;
}
