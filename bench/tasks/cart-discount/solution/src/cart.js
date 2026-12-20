'use strict';

const discounts = { SAVE10: 0.1 };

function total(items, { code } = {}) {
  const sum = items.reduce((acc, item) => acc + item.price * item.qty, 0);
  if (code === undefined) return sum;
  if (!Object.hasOwn(discounts, code)) throw new Error('Unknown discount code');
  return sum * (1 - discounts[code]);
}

module.exports = { total };
