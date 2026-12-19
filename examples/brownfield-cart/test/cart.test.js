'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { total } = require('../src/cart');

test('totals item prices multiplied by quantities', () => {
  assert.equal(total([{ price: 3, qty: 2 }, { price: 4, qty: 1 }]), 10);
});

test('an empty cart totals zero', () => {
  assert.equal(total([]), 0);
});
