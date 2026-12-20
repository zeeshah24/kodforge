'use strict';

const cents = value => Number(Math.round(Number(value.toPrecision(12) + 'e2')) + 'e-2');

function lineTotal(price, qty) {
  return cents(price * qty);
}

function invoiceTotal(lines) {
  return cents(lines.reduce((sum, line) => sum + lineTotal(line.price, line.qty), 0));
}

module.exports = { lineTotal, invoiceTotal };
