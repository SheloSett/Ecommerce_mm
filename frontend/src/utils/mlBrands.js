// Marcas en una publicación de Mercado Libre (11/12/2026). Mercado Libre cerró «Pack X20 Cables Usb 3 En 1» por
// propiedad intelectual: el título decía «SAM 30 pines», la descripción «Samsung» y una foto tenía el logo. La
// ventana «Publicar de nuevo» (components/admin/MlRelistModal.jsx) marca en rojo las marcas que siguen escritas.
// Solo avisa: no frena nada (hay marcas propias o permitidas). Las fotos no se pueden leer: eso lo mira el dueño.

// [cómo se muestra, cómo se busca]. Se busca como palabra entera, sin mayúsculas ni acentos; una marca de
// varias palabras se busca con las palabras seguidas. Pegada a un número también cuenta («iPhone13», «PS5»).
// Afuera a propósito: palabras comunes que también son marca (moto, switch, pixel, vivo, puma, honor).
const BRANDS = [
  ["Samsung", "samsung"], ["SAM (Samsung)", "sam"], ["Galaxy", "galaxy"],
  ["Apple", "apple"], ["iPhone", "iphone"], ["iPad", "ipad"], ["iPod", "ipod"], ["AirPods", "airpods"], ["AirPods", "air pods"],
  ["MacBook", "macbook"], ["iMac", "imac"], ["Lightning (Apple)", "lightning"], ["MagSafe", "magsafe"], ["Apple Watch", "apple watch"],
  ["Motorola", "motorola"], ["Xiaomi", "xiaomi"], ["Redmi", "redmi"], ["Huawei", "huawei"], ["Oppo", "oppo"], ["Realme", "realme"],
  ["Nokia", "nokia"], ["Alcatel", "alcatel"], ["TCL", "tcl"], ["LG", "lg"], ["Sony", "sony"],
  ["PlayStation", "playstation"], ["PS", "ps"], ["Xbox", "xbox"], ["Nintendo", "nintendo"],
  ["JBL", "jbl"], ["Beats", "beats"], ["Bose", "bose"], ["Philips", "philips"], ["Logitech", "logitech"],
  ["Lenovo", "lenovo"], ["Asus", "asus"], ["Acer", "acer"], ["HP", "hp"], ["Dell", "dell"], ["TP-Link", "tp link"],
  ["GoPro", "gopro"], ["Garmin", "garmin"], ["Fitbit", "fitbit"], ["Amazon", "amazon"], ["Alexa", "alexa"], ["Kindle", "kindle"],
  ["Google", "google"], ["Chromecast", "chromecast"], ["Stanley", "stanley"], ["Disney", "disney"], ["Marvel", "marvel"],
  ["Pokémon", "pokemon"], ["Hello Kitty", "hello kitty"], ["Barbie", "barbie"], ["Nike", "nike"], ["Adidas", "adidas"],
];

const fold = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const PHRASES = BRANDS.map(([label, phrase]) => [label, phrase.split(" ")]);

/** Las marcas escritas en un texto, sin repetir, en el orden de la lista. */
export function brandsIn(text) {
  const tokens = fold(text).split(/[^a-z0-9]+/).filter(Boolean);
  if (!tokens.length) return [];
  // «iphone13» o «ps5»: la palabra seguida de un número
  const same = (token, word) => token === word || (token.startsWith(word) && /^\d+$/.test(token.slice(word.length)));
  const found = [];
  for (const [label, words] of PHRASES) {
    if (found.includes(label)) continue;
    // «PS» suelto no: solo pegado a un número (PS4, PS5)
    if (words.length === 1 && words[0] === "ps") {
      if (tokens.some((t) => /^ps\d$/.test(t))) found.push(label);
      continue;
    }
    for (let i = 0; i + words.length <= tokens.length; i++) {
      if (words.every((w, j) => same(tokens[i + j], w))) { found.push(label); break; }
    }
  }
  return found;
}

/**
 * Dónde siguen escritas las marcas: [{ where: "el título", brands: ["Samsung"] }, …]. attributes: [{ name, value }]
 * (las características, con lo que hay escrito ahora en la ventana). La «Marca» genérica no cuenta.
 */
export function brandWarnings({ title, description, attributes = [] }) {
  const out = [];
  const add = (where, text) => { const brands = brandsIn(text); if (brands.length) out.push({ where, brands }); };
  add("el título", title);
  add("la descripción", description);
  for (const a of attributes) add(`la característica «${a.name}»`, a.value);
  return out;
}
