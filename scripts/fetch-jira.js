'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { main } = require('./lib');

function adf(node, depth = 0) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(item => adf(item, depth)).join('');
  if (!node || typeof node !== 'object') return '';
  const children = () => adf(node.content, depth);
  switch (node.type) {
    case 'doc': return children().trim();
    case 'text': return (node.marks || []).reduce((value, mark) => {
      if (mark.type === 'strong') return '**' + value + '**';
      if (mark.type === 'em') return '*' + value + '*';
      if (mark.type === 'code') return '\x60' + value + '\x60';
      if (mark.type === 'link' && /^https?:\/\//i.test(mark.attrs?.href)) return '[' + value + '](' + mark.attrs.href + ')';
      return value;
    }, node.text || '');
    case 'heading': return '\n' + '#'.repeat(Math.max(1, Math.min(6, Number(node.attrs?.level) || 2))) + ' ' + children() + '\n\n';
    case 'paragraph': return children() + '\n\n';
    case 'hardBreak': return '\n';
    case 'bulletList':
    case 'orderedList': return (node.content || []).map((item, index) => '  '.repeat(depth) +
      (node.type === 'bulletList' ? '- ' : (Number(node.attrs?.order || 1) + index) + '. ') + adf(item.content, depth + 1).trimEnd() + '\n').join('') + '\n';
    case 'codeBlock': return '\n\x60\x60\x60' + (node.attrs?.language || '') + '\n' + children().trimEnd() + '\n\x60\x60\x60\n\n';
    case 'blockquote': return children().trim().split('\n').map(line => '> ' + line).join('\n') + '\n\n';
    case 'mention': return node.attrs?.text || '';
    case 'inlineCard': return node.attrs?.url || '';
    case 'rule': return '\n---\n';
    default: return children();
  }
}
const display = value => {
  if (Array.isArray(value)) return value.map(display).filter(Boolean).join('\n');
  if (value?.type === 'doc') return adf(value);
  if (value && typeof value === 'object') return value.value ?? value.name ?? value.displayName ?? value.key ?? JSON.stringify(value);
  return value == null ? '' : String(value);
};
async function request(url, auth) {
  let response;
  try {
    response = await fetch(url, { headers: { Authorization: auth, Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(20000) });
  } catch { throw new Error('Could not connect to the configured Jira server (check its URL, connectivity and redirects).'); }
  if (response.status === 401 || response.status === 403) throw new Error(response.status + ': Jira credentials or issue permissions were rejected.');
  if (response.status === 404) throw new Error('404: Jira issue or endpoint not found.');
  if (!response.ok) throw new Error('Jira request failed (HTTP ' + response.status + ').');
  return response.json();
}
const issueLine = (base, issue, prefix = '') => '- ' + prefix + '[' + issue.key + '](' + base + '/browse/' +
  encodeURIComponent(issue.key) + ')' + (issue.fields?.summary ? ' — ' + issue.fields.summary : '');
main(async () => {
  const [input, option, out, ...extra] = process.argv.slice(2);
  if (!input || extra.length || (option && (option !== '--out' || !out))) throw new Error('Use fetch-jira.js <KEY|URL> [--out path].');
  let source;
  try { source = new URL(input); } catch { /* Jira keys are not URLs. */ }
  if (source && (!/^https?:$/.test(source.protocol) || source.username || source.password)) throw new Error('Use an HTTP(S) Jira issue link without embedded credentials.');
  const key = (source ? source.pathname.split('/').filter(Boolean).at(-1) : input)?.toUpperCase();
  if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(key || '')) throw new Error('Invalid Jira issue key.');
  const { JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_PAT } = process.env;
  if (!JIRA_BASE_URL && !source) throw new Error('Set JIRA_BASE_URL or pass a full Jira URL.');
  let base;
  try { base = new URL(JIRA_BASE_URL || source.origin); } catch { throw new Error('Invalid JIRA_BASE_URL.'); }
  if (base.username || base.password || base.search || base.hash || !/^https?:$/.test(base.protocol)) throw new Error('JIRA_BASE_URL must be an HTTP(S) base URL without credentials, query or fragment.');
  if (source && source.origin !== base.origin) throw new Error('Jira issue URL does not match the configured JIRA_BASE_URL origin.');
  if (!JIRA_PAT && (!JIRA_EMAIL || !JIRA_API_TOKEN)) throw new Error('Set JIRA_PAT (Data Center) or JIRA_EMAIL and JIRA_API_TOKEN (Cloud).');
  const baseUrl = base.href.replace(/\/+$/, '');
  const api = baseUrl + '/rest/api/' + (JIRA_PAT ? '2' : '3') + '/issue/' + key;
  const auth = JIRA_PAT ? 'Bearer ' + JIRA_PAT : 'Basic ' + Buffer.from(JIRA_EMAIL + ':' + JIRA_API_TOKEN).toString('base64');
  const issue = await request(api + '?expand=names&fields=*all', auth);
  const f = issue.fields || {};
  let comments = f.comment?.comments || [];
  if ((f.comment?.total || 0) > comments.length) {
    const page = await request(api + '/comment?startAt=' + Math.max(0, f.comment.total - 10) + '&maxResults=10', auth);
    comments = page.comments || [];
  } else if (!f.comment) {
    const page = await request(api + '/comment?orderBy=-created&maxResults=10', auth);
    comments = (page.comments || []).reverse();
  }
  const md = ['# ' + key + ': ' + (f.summary || ''), '', 'Source: ' + baseUrl + '/browse/' + key, '',
    ...Object.entries({ Type: f.issuetype, Status: f.status, Priority: f.priority, Labels: f.labels?.join(', '),
      Components: f.components?.map(display).join(', '), Parent: f.parent?.key }).filter(([, value]) => display(value))
      .map(([name, value]) => '- ' + name + ': ' + display(value)),
    '', '## Description', '', display(f.description) || '_No description._'];
  for (const [id, value] of Object.entries(f)) {
    if (!id.startsWith('customfield_') || value == null || !display(value).trim()) continue;
    md.push('', '## ' + (issue.names?.[id] || id), '', display(value));
  }
  if (f.subtasks?.length) md.push('', '## Subtasks', '', ...f.subtasks.map(sub => issueLine(baseUrl, sub)));
  const links = (f.issuelinks || []).flatMap(link => [
    ...(link.inwardIssue ? [issueLine(baseUrl, link.inwardIssue, (link.type?.inward || '') + ' ')] : []),
    ...(link.outwardIssue ? [issueLine(baseUrl, link.outwardIssue, (link.type?.outward || '') + ' ')] : [])]);
  if (links.length) md.push('', '## Linked issues', '', ...links);
  md.push('', '## Comments (last 10)', '');
  for (const comment of comments.slice(-10)) md.push('### ' + (comment.author?.displayName || 'Unknown') + ' — ' + (comment.created || ''), '', display(comment.body), '');
  if (!comments.length) md.push('_No comments._');
  const markdown = md.join('\n').trimEnd() + '\n';
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, markdown);
    console.log('Wrote ' + out);
  } else process.stdout.write(markdown);
});
