'use strict';

const { deny, hook } = require('./shell');
const write = /^(?:create|edit|transition|addOrEdit|delete|manage|update|convert|upload|watch|publish|execute(?:Write|Destructive))/i;

hook(({ tool_name: tool = '' }, cwd, root, state) => {
  if (state && state.phase !== 'reported' && /atlassian/i.test(tool) && write.test(tool.split('__').at(-1))) {
    deny('Atlassian tools are read-only during an active workflow; ask the developer to make this Jira change outside Kodforge.');
  }
}, { onError: 'deny' });
