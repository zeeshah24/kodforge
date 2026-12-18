'use strict';

const c = require('./core');
const { dispatch } = require('./phase/commands');

c.main(() => dispatch(process.argv.slice(2)));
