'use strict';

function lineTotal(price, qty) {
  return price * qty;
}

function invoiceTotal(lines) {
  return lines.reduce((sum, line) => sum + lineTotal(line.price, line.qty), 0);
}

module.exports = { lineTotal, invoiceTotal };
