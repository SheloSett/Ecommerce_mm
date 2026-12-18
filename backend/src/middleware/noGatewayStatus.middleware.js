// Cloudflare (la nube naranja del dominio) cambia toda respuesta 502 o 504 que sale del servidor por su propia página
// «Bad gateway»: el texto que explicaba qué pasó se pierde y el panel solo muestra «error 502». Lo vio el dueño el
// 18/12/2026 en los precios de Mercado Libre del publicador, pero pasaba en todos lados: acá se usa 502 para «Mercado
// Libre / la IA no respondió bien» en unos 25 lugares (mlPublish.apiFailed, mlInbox, mlSales, mlToWeb, ai...). En vez
// de cambiarlos uno por uno, a la salida se mandan como 503, que Cloudflare deja pasar con su texto. Ninguno de esos
// lugares es de la compra (el 503 que mira Checkout.jsx sale de los pedidos y sigue igual).
function noGatewayStatus(req, res, next) {
  const status = res.status.bind(res);
  res.status = (code) => status(code === 502 || code === 504 ? 503 : code);
  next();
}

module.exports = { noGatewayStatus };
