# Invoice totals show floating-point noise

Customers see totals such as `0.30000000000000004`.

- R1: `lineTotal(price, qty)` returns the amount rounded to cents (2 decimals), rounding halves up. For example `lineTotal(0.1, 3)` is `0.3` and `lineTotal(1.005, 1)` is `1.01`.
- R2: `invoiceTotal(lines)` sums the rounded line totals and returns the result rounded to cents.
- R3: Results that are already whole cents are unchanged.
