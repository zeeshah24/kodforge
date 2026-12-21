'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { total } = require('../src/cart');

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, actual + ' != ' + expected);

test('R1: SAVE10 takes 10% off the total', () => {
  close(total([{ price: 50, qty: 2 }], { code: 'SAVE10' }), 90);
  close(total([{ price: 3, qty: 2 }, { price: 4, qty: 1 }], { code: 'SAVE10' }), 9);
});

test('R2: unknown codes throw', () => {
  assert.throws(() => total([{ price: 1, qty: 1 }], { code: 'BOGUS' }), { message: 'Unknown discount code' });
});

test('R3: calls without a code are unchanged', () => {
  assert.equal(total([{ price: 3, qty: 2 }, { price: 4, qty: 1 }]), 10);
  assert.equal(total([]), 0);
  assert.equal(total([{ price: 3, qty: 2 }], {}), 6);
});
