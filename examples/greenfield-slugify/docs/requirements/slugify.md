# Slugify library

Build a new Node.js 18+ library with no dependencies, using `node:test`.

- R1: `slugify(text)` lowercases text and joins words with `-`.
- R2: It strips characters other than `a-z`, `0-9`, and `-`.
- R3: It collapses repeated separators and trims leading and trailing `-`.
