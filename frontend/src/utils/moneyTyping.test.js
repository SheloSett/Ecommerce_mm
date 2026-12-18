// Tests de la plata mientras se escribe (18/12/2026). Correr con: node --test src/utils/
import { test } from "node:test";
import assert from "node:assert/strict";
import { typeMoney, typeMoneyAt, parseMoney, showMoney, readPasted } from "./moneyTyping.js";

test("pone los puntos de miles solos y deja la coma de los centavos", () => {
  assert.equal(typeMoney("109999,99"), "109.999,99");
  assert.equal(typeMoney("1500"), "1.500");
  assert.equal(typeMoney("1234567"), "1.234.567");
  assert.equal(typeMoney("999"), "999");
  assert.equal(typeMoney(""), "");
  assert.equal(typeMoney("$ 97.999,99"), "97.999,99", "pegado con signo y puntos");
});

test("tecla por tecla: los puntos se acomodan y la coma se puede escribir", () => {
  // 1.234 + "5" → 12.345; + "," → 12.345, (sigue la coma para los centavos)
  assert.equal(typeMoney("1.2345"), "12.345");
  assert.equal(typeMoney("12.345,"), "12.345,");
  assert.equal(typeMoney("12.345,9"), "12.345,9");
  assert.equal(typeMoney("12.345,999"), "12.345,99", "hasta 2 centavos");
  assert.equal(typeMoney(",5"), "0,5");
  assert.equal(typeMoney("0007"), "7");
});

test("un punto al final después de 4 números o más es la coma (teclado numérico)", () => {
  assert.equal(typeMoney("1.234."), "1.234,");
  assert.equal(typeMoney("109.999."), "109.999,");
  assert.equal(typeMoney("1.234,5."), "1.234,5", "si ya hay coma, el punto no cuenta");
});

test("con 1 a 3 números el punto es de miles: escribir 1.234 a mano sigue andando", () => {
  // tecla por tecla: «1» → «1.» queda 1 → 12 → 123 → 1.234
  assert.equal(typeMoney("1."), "1");
  assert.equal(typeMoney("123."), "123");
  assert.equal(typeMoney("1234"), "1.234");
});

test("pegar un precio: el punto se entiende según cómo viene", () => {
  assert.equal(readPasted("109999.99"), 109999.99);
  assert.equal(readPasted("$ 109.999,99"), 109999.99);
  assert.equal(readPasted("1.234"), 1234);
  assert.equal(readPasted("1.234.567"), 1234567);
  assert.equal(readPasted("1,234.50"), 1234.5);
  assert.equal(readPasted("10000"), 10000);
  assert.equal(readPasted("hola"), null);
  assert.equal(readPasted("1,2,3"), null);
});

test("borrar un número vuelve a acomodar los puntos", () => {
  assert.equal(typeMoney("12.34"), "1.234");
  assert.equal(typeMoney("1.23"), "123");
});

test("el cursor queda después del mismo número aunque se agreguen o saquen puntos", () => {
  // «1.234» con el cursor al final, se escribe 5 → «12.345» y el cursor al final
  assert.deepEqual(typeMoneyAt("1.2345", 6), { text: "12.345", caret: 6 });
  // «1.234», se escribe 9 después del 1 → «19.234», cursor después del 9
  assert.deepEqual(typeMoneyAt("19.234", 2), { text: "19.234", caret: 2 });
  // «12.345», se borra el 2 (cursor después del 1) → «1.345», cursor después del 1
  assert.deepEqual(typeMoneyAt("1.345", 1), { text: "1.345", caret: 1 });
  // «999» + «9» al final → «9.999», cursor al final
  assert.deepEqual(typeMoneyAt("9999", 4), { text: "9.999", caret: 5 });
});

test("de texto a número y de número a texto", () => {
  assert.equal(parseMoney("109.999,99"), 109999.99);
  assert.equal(parseMoney("1.500"), 1500);
  assert.equal(parseMoney("12,"), 12);
  assert.equal(parseMoney(""), 0);
  assert.equal(showMoney(109999.99), "109.999,99");
  assert.equal(showMoney(1500), "1.500");
  assert.equal(showMoney(1500.5), "1.500,50");
  assert.equal(showMoney(0), "");
  assert.equal(parseMoney(showMoney(97999.99)), 97999.99);
});
