'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { lineTotal, invoiceTotal } = require('../src/invoice');

test('R1: line totals are rounded to cents, halves up', () => {
  assert.equal(lineTotal(0.1, 3), 0.3);
  assert.equal(lineTotal(1.005, 1), 1.01);
  assert.equal(lineTotal(2.675, 1), 2.68);
  assert.equal(lineTotal(19.99, 3), 59.97);
});

test('R2: invoice totals sum rounded lines', () => {
  assert.equal(invoiceTotal([{ price: 0.1, qty: 3 }, { price: 0.2, qty: 3 }]), 0.9);
  assert.equal(invoiceTotal([{ price: 1.005, qty: 1 }, { price: 1.005, qty: 1 }]), 2.02);
});

test('R3: whole-cent results are unchanged', () => {
  assert.equal(lineTotal(2, 3), 6);
  assert.equal(invoiceTotal([{ price: 2, qty: 3 }, { price: 4, qty: 1 }]), 10);
  assert.equal(invoiceTotal([]), 0);
});
