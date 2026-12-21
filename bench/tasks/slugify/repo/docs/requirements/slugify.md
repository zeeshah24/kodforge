# Slugify library

Build a new Node.js 18+ library with no dependencies, using `node:test`. Export `slugify` from `index.js` at the repository root (`module.exports = { slugify }`), and make `npm test` run the tests.

- R1: `slugify(text)` lowercases text and joins whitespace-separated words with `-`.
- R2: It strips characters other than `a-z`, `0-9`, and `-`.
- R3: It collapses repeated `-` into one and trims leading and trailing `-`.
