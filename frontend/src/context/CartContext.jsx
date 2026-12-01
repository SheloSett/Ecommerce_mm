import { createContext, useContext, useState, useEffect, useCallback, useRef } from "react";
import { useLocation } from "react-router-dom";
import { useCustomerAuth } from "./CustomerAuthContext";
import { cartsApi } from "../services/api";
import { storageGet } from "../utils/storage";
import toast from "react-hot-toast";
import { guestKey, readGuestCart, writeGuestCart, addGuestLine, setGuestQuantity, removeGuestLine, setGuestPrice, restoreGuestLine } from "../utils/guestCart";
import { cartLineStock } from "../utils/cartLineStock";

// Rutas donde sí queremos real-time (SSE): el cliente está mirando o editando el carrito,
// así que si el admin lo modifica/limpia debe verse al instante. En el resto de la app
// usamos solo polling cada 30s para no ocupar slots del pool HTTP/1.1.
const REALTIME_CART_PATHS = ["/carrito", "/checkout", "/pagar-cotizacion"];

const CartContext = createContext(null);

// Convierte un CartItem de la BD al formato interno del carrito
// cartItemId: ID del registro en BD (para PATCH/DELETE via API)
// id: productId (para deduplicación y compatibilidad con componentes existentes)
const mapItem = (dbItem) => ({
  cartItemId:   dbItem.id,
  id:           dbItem.productId,
  name:         dbItem.name,
  price:        dbItem.price,
  quantity:     dbItem.quantity,
  image:        dbItem.image,
  images:       dbItem.image ? [dbItem.image] : [],
  // Antes: stock: dbItem.product?.stock ?? -1 — sin mirar stockUnlimited y, en una línea con variante, el
  // stock del padre (casi siempre 0): el carrito topeaba la cantidad a 0 y la línea se borraba (01/12/2026).
  // Ahora -1 = sin tope (ilimitado o desconocido) y la variante usa su propio stock (ver utils/cartLineStock.js).
  stock:        cartLineStock(dbItem),
  // ivaRate: alícuota del producto (10.5 o 21%). Default 21 si no viene del backend.
  ivaRate:      dbItem.product?.ivaRate ?? 21,
  // currency: moneda efectiva del ítem (variante > producto). GET /me ya la resuelve y la manda
  // en dbItem.currency; el POST de agregar solo trae el campo crudo del producto (sin resolver
  // variante) — se usa como fallback hasta el próximo fetchCart().
  currency:     dbItem.currency ?? dbItem.product?.currency ?? "ARS",
  variantId:    dbItem.variantId    ?? null,
  variantLabel: dbItem.variantLabel ?? null,
  // outOfStock viene del backend: true si el producto/variante no tiene stock
  // o si el producto fue despublicado (active=false). Permite avisar al cliente
  // que un item agregado previamente al carrito ya no se puede comprar.
  outOfStock:   dbItem.outOfStock === true,
  // priceChanged/previousPrice: el precio de este item cambió desde que lo agregó al carrito
  // (típicamente porque terminó una campaña de ofertas). `price` ya viene con el valor VIGENTE
  // —el mismo que va a cobrar el checkout— y previousPrice es el que veía antes, para avisarle
  // en vez de que se entere recién cuando le llega el pedido.
  priceChanged:  dbItem.priceChanged === true,
  previousPrice: dbItem.previousPrice ?? null,
});

// Los ítems de la respuesta del carrito, o ninguno si la respuesta no tiene la forma esperada.
const itemsOf = (data) => (Array.isArray(data?.items) ? data.items.map(mapItem) : []);

export function CartProvider({ children }) {
  const { customer } = useCustomerAuth();
  const [items, setItems]     = useState([]);
  // Antes: const [loading, setLoading] = useState(false); y cada operación lo apagaba en su finally: con dos
  // operaciones a la vez, la primera en terminar lo apagaba aunque la otra siguiera. Ahora cuenta las que
  // están en curso y se apaga cuando terminó la última (01/12/2026).
  const [loading, setLoadingFlag] = useState(false);
  const pendingOps = useRef(0);
  const setLoading = (on) => {
    pendingOps.current = Math.max(0, pendingOps.current + (on ? 1 : -1));
    setLoadingFlag(pendingOps.current > 0);
  };
  // loaded: ya llegó una respuesta (buena o mala) del carrito de esta sesión. loadError: el último pedido del
  // carrito falló. Antes un pedido fallido dejaba el carrito en [] y el checkout y el carrito mostraban "Tu
  // carrito está vacío" (01/12/2026): ahora queda lo que había y las pantallas avisan "No pudimos cargar tu
  // carrito — Reintentar".
  // loadedKey: de qué sesión es la última respuesta ("guest" o el id del cliente). Así, en el render en que
  // recién se restauró la sesión, la respuesta del carrito sin cuenta no cuenta como "ya cargó".
  const [loadedKey, setLoadedKey] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const loaded = loadedKey === (customer?.id ?? "guest");

  // Calcula el precio efectivo según el tipo de cliente:
  // - MAYORISTA: usa wholesaleSalePrice si existe y < wholesalePrice, sino wholesalePrice, sino price
  // - MINORISTA: usa salePrice si existe y < price, sino price
  const getEffectivePrice = useCallback((product) => {
    const isMayorista = customer?.type === "MAYORISTA";
    if (isMayorista && product.wholesalePrice) {
      if (product.wholesaleSalePrice && product.wholesaleSalePrice < product.wholesalePrice) {
        return product.wholesaleSalePrice;
      }
      return product.wholesalePrice;
    }
    if (!isMayorista && product.salePrice && product.salePrice < product.price) return product.salePrice;
    return product.price;
  }, [customer?.type]);

  // Cada pedido del carrito lleva un número: si mientras viajaba se pidió otro (por ejemplo, el cliente
  // inició sesión), la respuesta vieja se descarta para no pisar el carrito nuevo.
  const fetchSeq = useRef(0);

  // Fetch del carrito desde el backend (fuente de verdad)
  const fetchCart = useCallback(async () => {
    const seq = ++fetchSeq.current;
    const setLoaded = () => setLoadedKey(customer?.id ?? "guest");
    // Sin cuenta: el carrito vive en el navegador (utils/guestCart.js) y el servidor le pone nombre, foto,
    // precio de hoy y disponibilidad. Antes: sin cuenta no había carrito (setItems([])).
    if (!customer) {
      const lines = readGuestCart();
      if (lines.length === 0) { setItems([]); setLoadError(false); setLoaded(); return; }
      try {
        const res = await cartsApi.guest(lines);
        if (seq === fetchSeq.current) { setItems(itemsOf(res.data)); setLoadError(false); setLoaded(); }
      } catch {
        // Sin conexión: queda lo que se estaba mostrando, pero se avisa (antes no se marcaba nada y, en la
        // primera carga, el carrito se veía vacío)
        if (seq === fetchSeq.current) { setLoadError(true); setLoaded(); }
      }
      return;
    }
    try {
      const res = await cartsApi.getMe();
      if (seq === fetchSeq.current) { setItems(itemsOf(res.data)); setLoadError(false); setLoaded(); }
    } catch {
      // Antes: if (seq === fetchSeq.current) setItems([]); — un error de red vaciaba el carrito en pantalla
      // ("Tu carrito está vacío" en el checkout) y "Repetir pedido" guardaba ese [] como carrito anterior.
      if (seq === fetchSeq.current) { setLoadError(true); setLoaded(); }
    }
  }, [customer?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Lo que el cliente cargó antes de iniciar sesión pasa al carrito de su cuenta (el servidor suma las
  // cantidades si ya lo tenía y pone el precio que le corresponde a esa cuenta).
  const mergeGuestCart = async () => {
    const lines = readGuestCart();
    if (lines.length === 0) return;
    writeGuestCart([]); // se vacía ya: si esto corre dos veces seguidas, la segunda no vuelve a sumar lo mismo
    let guestItems;
    try {
      guestItems = itemsOf((await cartsApi.guest(lines)).data);
    } catch {
      writeGuestCart([...readGuestCart(), ...lines]); // no se pudo consultar: queda para el próximo intento
      return;
    }
    // Lo que no se pudo pasar por un problema pasajero vuelve al carrito del navegador, para no perderlo
    const pending = [];
    for (const it of guestItems) {
      try {
        await cartsApi.addItem({
          productId: it.id, quantity: it.quantity, name: it.name, price: it.price,
          image: it.image, variantId: it.variantId, variantLabel: it.variantLabel,
        });
      } catch (err) {
        // 4xx: a esta cuenta no se le puede vender (lo despublicaron, es para otro tipo de cliente): se
        // descarta. Sin respuesta, un error del servidor, la sesión rechazada o el tope de pedidos son
        // pasajeros: esa línea se guarda para el próximo intento.
        const status = err.response?.status;
        const gone = status >= 400 && status < 500 && status !== 401 && status !== 429;
        const line = lines.find((l) => guestKey(l.productId, l.variantId) === it.cartItemId);
        if (!gone && line) pending.push(line);
      }
    }
    if (pending.length) writeGuestCart([...readGuestCart(), ...pending]);
  };

  // Al cambiar de usuario (login/logout), cargar el carrito que corresponde
  useEffect(() => {
    let cancelled = false;
    // Mientras llega el carrito nuevo no se sigue mostrando el del usuario anterior (al cerrar sesión, el de
    // la cuenta con sus precios; al entrar, el del navegador)
    fetchSeq.current++;
    setItems([]);
    setLoadedKey(null);   // hasta que llegue el carrito nuevo, las pantallas muestran "cargando" y no "vacío"
    setLoadError(false);
    (async () => {
      if (customer) await mergeGuestCart();
      if (!cancelled) fetchCart();
    })();
    return () => { cancelled = true; };
  }, [customer?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Polling de fondo: en cualquier página, refresca el carrito cada 30s y al volver a la pestaña.
  // Esto cubre las páginas donde no abrimos SSE (home, catálogo, etc.).
  // Sin cuenta nadie más cambia el carrito: alcanza con refrescar al volver a la pestaña (precios y stock).
  useEffect(() => {
    const interval = customer ? setInterval(fetchCart, 30000) : null;
    const onFocus  = () => fetchCart();
    window.addEventListener("focus", onFocus);
    return () => {
      if (interval) clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [customer?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // El tipo de cliente se refresca desde el servidor (CustomerAuthContext, 01/12/2026): si cambió en esta
  // misma sesión (el admin lo pasó a mayorista o a minorista), el carrito se vuelve a pedir para que traiga
  // los precios del tipo nuevo, sin esperar los 30 s del polling.
  const prevType = useRef(customer?.type);
  useEffect(() => {
    const before = prevType.current;
    prevType.current = customer?.type;
    if (customer && before && customer.type && before !== customer.type) fetchCart();
  }, [customer?.type]); // eslint-disable-line react-hooks/exhaustive-deps

  // Guarda el carrito sin cuenta y lo vuelve a pedir al servidor (cambio de cantidad o sacar una línea).
  // key: la línea que se tocó; el precio que responda el servidor queda como su "precio al agregar".
  const changeGuestCart = async (lines, key) => {
    writeGuestCart(lines);
    const seq = ++fetchSeq.current;
    setLoading(true);
    try {
      const list = lines.length ? itemsOf((await cartsApi.guest(lines)).data) : [];
      const touched = list.find((i) => i.cartItemId === key);
      if (touched) writeGuestCart(setGuestPrice(readGuestCart(), key, touched.price));
      if (seq === fetchSeq.current) setItems(list);
    } catch (err) {
      console.error("Error al actualizar el carrito:", err);
      // Sin conexión: el cambio se refleja igual, con lo que ya se estaba mostrando
      const qty = new Map(lines.map((l) => [guestKey(l.productId, l.variantId), l.quantity]));
      setItems((prev) => prev.filter((i) => qty.has(i.cartItemId)).map((i) => ({ ...i, quantity: qty.get(i.cartItemId) })));
    } finally {
      setLoading(false);
    }
  };

  // SSE: solo en las rutas críticas (carrito/checkout/pagar) para tener push instantáneo si el
  // admin modifica/limpia el carrito durante el checkout. Fuera de esas rutas el SSE se cierra
  // y libera el slot del pool HTTP/1.1.
  const location = useLocation();
  const needsRealtimeCart = REALTIME_CART_PATHS.some((p) => location.pathname.startsWith(p));
  useEffect(() => {
    if (!customer || !needsRealtimeCart) return;
    const token = storageGet("customer_token");
    if (!token) return;

    const API_URL = import.meta.env.VITE_API_URL || "http://localhost:4000";
    const es = new EventSource(`${API_URL}/api/carts/sse?token=${encodeURIComponent(token)}`);

    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.type === "cart_cleared" || data.type === "cart_updated") {
          fetchCart();
        }
      } catch {
        // Ignorar mensajes malformados
      }
    };

    es.onerror = () => es.close();

    return () => es.close();
  }, [customer?.id, needsRealtimeCart]); // eslint-disable-line react-hooks/exhaustive-deps

  // Agrega un item al carrito — llama directo al backend sin localStorage
  // priceOverride: si se pasa, usa ese precio en vez del precio efectivo (para descuentos por cantidad)
  const addItem = async (product, quantity = 1, priceOverride = null, variantId = null, variantLabel = null) => {
    const effectivePrice = priceOverride !== null ? priceOverride : getEffectivePrice(product);
    // Sin cuenta: se guarda en el navegador. Antes: if (!customer) return; (no se podía agregar nada)
    if (!customer) {
      const key = guestKey(product.id, variantId);
      const before = readGuestCart();
      const previous = before.find((l) => guestKey(l.productId, l.variantId) === key);
      const lines = addGuestLine(before, { productId: product.id, variantId, quantity });
      const fail = (message) => Object.assign(new Error(message), { response: { data: { error: message } } });
      if (!lines.some((l) => guestKey(l.productId, l.variantId) === key)) {
        throw fail("Tu carrito ya tiene muchos productos distintos. Sacá alguno para agregar otro.");
      }
      // Se guarda ya en el navegador: así dos "Agregar" seguidos no se pisan (el segundo ya ve al primero).
      // Si después el servidor dice que no se puede comprar, o no responde, se deshace.
      writeGuestCart(lines);
      const seq = ++fetchSeq.current;
      setLoading(true);
      try {
        const list = itemsOf((await cartsApi.guest(lines)).data);
        const added = list.find((i) => i.cartItemId === key);
        if (!added || added.outOfStock) {
          writeGuestCart(removeGuestLine(readGuestCart(), key));
          throw fail("Este producto ya no está disponible");
        }
        // El precio que respondió el servidor queda como "precio al agregar"
        writeGuestCart(setGuestPrice(readGuestCart(), key, added.price));
        if (seq === fetchSeq.current) setItems(list);
      } catch (err) {
        // Sin respuesta del servidor no se sabe si se puede comprar: la línea vuelve a como estaba
        if (!err.response) writeGuestCart(restoreGuestLine(readGuestCart(), key, previous));
        console.error("Error al agregar item:", err);
        throw err;
      } finally {
        setLoading(false);
      }
      return;
    }
    // Con cuenta: cada cambio lleva su número (como el carrito sin cuenta, más arriba). Antes estas tres
    // operaciones no lo cambiaban y un refresco lento que ya estaba viajando (al volver a la pestaña, el
    // polling) llegaba después y pisaba el cambio recién hecho con el carrito de antes (01/12/2026).
    const seq = ++fetchSeq.current;
    setLoading(true);
    try {
      const res = await cartsApi.addItem({
        productId:    product.id,
        quantity,
        name:         product.name,
        price:        effectivePrice,
        image:        product.images?.[0] || null,
        variantId:    variantId    || null,
        variantLabel: variantLabel || null,
      });
      // Antes: setItems(res.data.items.map(mapItem)); — sin el control del número, y si la respuesta no
      // traía items tiraba y el cliente veía "No se pudo agregar" aunque se hubiera agregado.
      if (seq === fetchSeq.current) { setItems(itemsOf(res.data)); markLoaded(); }
    } catch (err) {
      console.error("Error al agregar item:", err);
      throw err;
    } finally {
      setLoading(false);
    }
  };

  // Después de un cambio que falló (con cuenta) se vuelve a pedir el carrito, para que la pantalla muestre
  // lo que de verdad quedó en el servidor (y no lo que el cliente creyó cambiar).
  const failedChange = (err, fallback) => {
    toast.error(err.response?.data?.error || fallback);
    fetchCart();
  };

  // Actualiza la cantidad de un item — usa cartItemId (ID del registro en BD)
  const updateQuantity = async (cartItemId, quantity) => {
    if (!customer) return changeGuestCart(setGuestQuantity(readGuestCart(), cartItemId, quantity), cartItemId);
    const seq = ++fetchSeq.current; // ver addItem
    setLoading(true);
    try {
      const res = await cartsApi.updateMyItem(cartItemId, quantity);
      if (seq === fetchSeq.current) { setItems(itemsOf(res.data)); markLoaded(); }
    } catch (err) {
      // Antes solo console.error: la cantidad no cambiaba y el cliente no sabía por qué (01/12/2026)
      console.error("Error al actualizar cantidad:", err);
      failedChange(err, "No se pudo cambiar la cantidad. Probá de nuevo.");
    } finally {
      setLoading(false);
    }
  };

  // Elimina un item del carrito — usa cartItemId (ID del registro en BD)
  const removeItem = async (cartItemId) => {
    if (!customer) return changeGuestCart(removeGuestLine(readGuestCart(), cartItemId), cartItemId);
    const seq = ++fetchSeq.current; // ver addItem
    setLoading(true);
    try {
      const res = await cartsApi.removeMyItem(cartItemId);
      if (seq === fetchSeq.current) { setItems(itemsOf(res.data)); markLoaded(); }
    } catch (err) {
      // Antes solo console.error: el producto seguía en el carrito sin ningún aviso (01/12/2026)
      console.error("Error al eliminar item:", err);
      failedChange(err, "No se pudo sacar el producto del carrito. Probá de nuevo.");
    } finally {
      setLoading(false);
    }
  };

  // Carga los items de un pedido anterior al carrito para "Repetir pedido"
  // Limpia el carrito actual y agrega los items con precios vigentes.
  //
  // Antes cortaba en el primer ítem que fallaba (por ejemplo, una variante que se desactivó): el carrito
  // ya estaba vaciado, quedaba a medio llenar y el cliente solo veía "Error al cargar el pedido", sin saber
  // qué faltó. Ahora, como mergeGuestCart (más arriba): agrega lo que se puede, saltea lo que no y avisa
  // qué productos quedaron afuera. Si no se pudo agregar ninguno, vuelve a cargar lo que tenía antes y
  // falla como siempre (el que llama muestra el error).
  const repeatOrder = async (orderItems) => {
    if (!customer) return;
    setLoading(true);
    // Antes: const previousItems = items; — lo que había en pantalla. Si el último pedido del carrito había
    // fallado, eso era [] (o algo viejo): se vaciaba el carrito del servidor y después no había qué
    // devolverle. Ahora se lee el carrito del servidor antes de tocar nada, y si no se puede leer no se
    // vacía (01/12/2026).
    let previousItems;
    try {
      previousItems = itemsOf((await cartsApi.getMe()).data);
    } catch (err) {
      setLoading(false);
      console.error("Repetir pedido: no se pudo leer el carrito actual:", err);
      toast.error("No pudimos leer tu carrito actual, así que no lo tocamos. Probá de nuevo en un momento.");
      throw err;
    }
    const skipped = [];          // nombres de lo que no se pudo agregar
    let added = 0;
    try {
      // 1. Limpiar carrito actual
      await cartsApi.clearMyCart();

      // 2. Agregar cada item del pedido con precio efectivo actual
      // isMayorista ya no se usa para decidir las variantes (ahora se usa el flag
      // variantByAdmin del item), pero se deja comentado por si vuelve a hacer falta.
      // const isMayorista = customer?.type === "MAYORISTA";
      for (const item of orderItems) {
        const name = item.product?.name || item.productName || "Producto eliminado";
        // Productos que ya no existen o están desactivados. Antes se salteaban sin avisar: ahora van a la lista.
        if (!item.product?.active) { skipped.push(name); continue; }

        // Precio efectivo según tipo de cliente; si es null/undefined, usa el precio histórico del pedido
        const effectivePrice = getEffectivePrice(item.product) ?? item.price;
        // No copiar la variante si fue asignada por el admin en la cotización (variantByAdmin).
        // Esas variantes las elige el admin al separar el pedido, no el cliente, así que al
        // repetir no deben heredarse. Las variantes que eligió el cliente (variantByAdmin=false)
        // sí se copian, tanto para mayoristas como minoristas.
        // Revisado (11/2026) y se deja así a propósito: la línea sin variante vuelve a entrar como
        // cotización para que el admin reparta de nuevo (si la había partido en varias variantes, se
        // suman en una sola línea, que es lo que pidió el cliente). Además el cliente casi nunca ve esas
        // variantes y POST /carts/my/items rechaza una variante que no es visible para su tipo de cliente.
        const skipVariant = item.variantByAdmin === true;
        try {
          await cartsApi.addItem({
            productId:    item.productId,
            quantity:     item.quantity,
            name:         item.product.name,
            price:        effectivePrice,
            image:        item.product.images?.[0] || null,
            variantId:    skipVariant ? null : (item.variantId    || null),
            variantLabel: skipVariant ? null : (item.variantLabel || null),
          });
          added++;
        } catch (err) {
          // Antes el error cortaba el for (y el resto del pedido no se cargaba)
          console.error(`Repetir pedido: no se pudo agregar "${name}":`, err);
          skipped.push(name);
        }
      }

      // Nada del pedido se pudo agregar: el carrito no queda vacío, vuelve lo que tenía (lo que ya no
      // se pueda agregar, queda afuera)
      if (added === 0) {
        for (const it of previousItems) {
          try {
            await cartsApi.addItem({
              productId: it.id, quantity: it.quantity, name: it.name, price: it.price,
              image: it.image, variantId: it.variantId, variantLabel: it.variantLabel,
            });
          } catch { /* ya no se puede comprar: queda afuera */ }
        }
      }

      // 3. Refrescar el carrito desde el backend
      await fetchCart();

      if (skipped.length > 0) {
        const unique = [...new Set(skipped)];
        toast.error(
          `${unique.length === 1 ? "No se pudo agregar" : "No se pudieron agregar"}: ${unique.join(", ")}. Ya no ${unique.length === 1 ? "está disponible" : "están disponibles"} o cambiaron sus opciones.`,
          { duration: 8000 }
        );
      }
      if (added === 0) throw new Error("Ningún producto del pedido se pudo agregar al carrito");
    } catch (err) {
      console.error("Error al repetir pedido:", err);
      throw err;
    } finally {
      setLoading(false);
    }
  };

  // Limpia el carrito completo — usado después del pago en Checkout/PaymentResult
  // Un cambio o vaciado que salió bien también deja el carrito "cargado" (01/12/2026): como descartan la
  // respuesta de un pedido que ya estaba viajando, sin esto la pantalla podía quedar en "cargando" para
  // siempre (ej. volver de Mercado Pago y vaciarse antes de que llegara la primera carga).
  const markLoaded = () => { setLoadedKey(customer?.id ?? "guest"); setLoadError(false); };

  const clearCart = async () => {
    if (!customer) {
      // Sin cuenta: el carrito es el del navegador
      fetchSeq.current++;
      writeGuestCart([]);
      setItems([]);
      markLoaded();
      return;
    }
    fetchSeq.current++; // un refresco que ya estaba viajando no vuelve a traer lo que se acaba de comprar
    try {
      await cartsApi.clearMyCart();
    } catch {
      // Falla silenciosa — el estado local se limpia de todas formas
    }
    setItems([]);
    markLoaded();
  };

  const totalItems = items.reduce((sum, i) => sum + i.quantity, 0);
  const totalPrice = items.reduce((sum, i) => sum + i.price * i.quantity, 0);

  // loaded / loadError / reload (01/12/2026): para que el carrito y el checkout distingan "vacío" de "no se
  // pudo cargar" y ofrezcan Reintentar. Antes: value={{ items, loading, totalItems, totalPrice, addItem,
  // removeItem, updateQuantity, clearCart, repeatOrder }}
  return (
    <CartContext.Provider
      value={{ items, loading, loaded, loadError, reload: fetchCart, totalItems, totalPrice, addItem, removeItem, updateQuantity, clearCart, repeatOrder }}
    >
      {children}
    </CartContext.Provider>
  );
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error("useCart debe usarse dentro de CartProvider");
  return ctx;
}
