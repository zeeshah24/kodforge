'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { slugify } = require('../index.js');

test('R1: lowercases and joins words with -', () => {
  assert.equal(slugify('Hello World'), 'hello-world');
  assert.equal(slugify('Release 2 Notes'), 'release-2-notes');
});

test('R2: strips other characters', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
  assert.equal(slugify('C3PO & R2D2'), 'c3po-r2d2');
});

test('R3: collapses and trims separators', () => {
  assert.equal(slugify('  a  --  b  '), 'a-b');
  assert.equal(slugify('-hello-'), 'hello');
  assert.equal(slugify('!!!'), '');
});
