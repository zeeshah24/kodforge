'use strict';

const path = require('node:path');
const c = require('../core');

const optional = ['clarify', 'refactor', 'run', 'docs'];
const storyKey = /^[A-Za-z][A-Za-z0-9_]+-\d+$/;
const fail = message => { throw new Error(message); };
const output = value => console.log(JSON.stringify(value, null, 2));
const now = () => new Date().toISOString();
const log = (state, phase, extra = {}) => state.history.push({ phase, ts: now(), ...extra });
const phaseIndex = name => c.PHASES.indexOf(name);
const planPath = (root, state) => path.join(root, 'docs', 'plans', c.slug(state.feature) + '.md');

module.exports = { optional, storyKey, fail, output, now, log, phaseIndex, planPath };
