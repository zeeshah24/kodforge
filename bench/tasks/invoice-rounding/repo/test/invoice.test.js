'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { lineTotal, invoiceTotal } = require('../src/invoice');

test('multiplies price by quantity', () => {
  assert.equal(lineTotal(2, 3), 6);
});

test('sums invoice lines', () => {
  assert.equal(invoiceTotal([{ price: 2, qty: 3 }, { price: 4, qty: 1 }]), 10);
});
