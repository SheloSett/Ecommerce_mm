// ¿Cambió una cotización entre lo que el cliente está mirando y lo que tiene el servidor? (01/12/2026)
//
// Lo usa la pantalla de pago (PayQuotation.jsx): antes la cotización se cargaba una sola vez al entrar y se
// pagaba con esos datos, así que si la tienda la modificaba mientras el cliente tenía la página abierta,
// el botón decía un total y se cobraba otro (y la pantalla de "¡Listo!" mostraba el viejo). Ahora se pide
// de nuevo justo antes de pagar y, si cambió algo de lo que se cobra, se le muestra la nueva y no se paga.
//
// No se compara updatedAt: cambia con cualquier cosa (por ejemplo, cuando el admin la marca como vista),
// y frenaría el pago sin que haya cambiado nada para el cliente.

const num = (v) => (v == null || v === "" ? null : Number(v));

// Lo que importa para cobrar: estado, montos y líneas (producto, variante, cantidad, precio, moneda)
export function quoteSignature(quote) {
  if (!quote) return null;
  const items = (Array.isArray(quote.items) ? quote.items : []).map((i) => [
    i.id ?? null, i.productId ?? null, i.variantId ?? null, num(i.quantity), num(i.price), i.currency || "ARS",
  ]);
  return JSON.stringify({
    status:   quote.status ?? null,
    total:    num(quote.total),
    shipping: num(quote.shippingCost),
    iva:      num(quote.ivaAmount),
    items,
  });
}

export function quoteChanged(shown, fresh) {
  return quoteSignature(shown) !== quoteSignature(fresh);
}
