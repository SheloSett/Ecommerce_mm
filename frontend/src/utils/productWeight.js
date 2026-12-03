// El panel usa gramos y la API de productos guarda kilogramos.
export function gramsFromKg(kg) {
  if (kg == null || kg === "") return "";
  return String(Number((Number(kg) * 1000).toPrecision(15)));
}

export function kgFromGrams(grams) {
  if (grams == null || grams === "") return "";
  return String(Number(String(grams).replace(",", ".")) / 1000);
}
