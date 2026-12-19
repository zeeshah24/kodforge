# Cart discounts

- R1: `total(items, { code })` applies a 10% discount for code `SAVE10`.
- R2: Unknown codes throw `Error('Unknown discount code')`.
- R3: Existing calls without a code are unchanged.
