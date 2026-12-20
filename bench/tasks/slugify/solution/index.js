'use strict';

function slugify(text) {
  return String(text).toLowerCase().trim().split(/\s+/).join('-')
    .replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

module.exports = { slugify };
