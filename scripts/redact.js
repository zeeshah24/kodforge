'use strict';

const hidden = '[REDACTED]';
const privateKeyStart = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const privateKeyEnd = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const secret = '(?:[\\w.-]*[_-])?(?:password|passwd|pwd|passphrase|token|api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key|client[_-]?secret|secret|auth[_-]?token)';
const value = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;,}"']+/.source;
const assignment = new RegExp('(?<![\\w.-])(["\\x27]?' + secret + '["\\x27]?\\s*(?:=|:)\\s*)(' + value + ')', 'gi');
const flag = new RegExp('((?:^|\\s)--' + secret + '\\s+)(' + value + ')', 'gi');
const basicUser = /(^|\s)((?:-u(?:[ \t]+|(?=[^\s-]))|--(?:proxy-)?user(?:[ \t]+|=)))("[^"\r\n]*:[^"\r\n]*"|'[^'\r\n]*:[^'\r\n]*'|[^\s"'\\:]+:[^\s"'\\]+)/g;
const containerExecutable = /(?:docker|podman)(?:\.exe)?/.source;
const containerOptions = new RegExp(/(?:^|[\s"';&|])/.source + '(?:"(?:[^"\\r\\n]*[\\\\/])?' + containerExecutable +
  '"|\\x27(?:[^\\x27\\r\\n]*[\\\\/])?' + containerExecutable + '\\x27|(?:[^\\s"\\x27;&|]*[\\\\/])?' +
  containerExecutable + ')' + /[ \t]+(?:run|exec|create)\b([^;&|\r\n]*)$/.source, 'i');
function containerUser(option, prefix) {
  if (!/^(?:-u|--user)(?:\s|=|$)/.test(option)) return false;
  const options = containerOptions.exec(prefix)?.[1];
  if (options === undefined) return false;
  const args = options.match(/(?:[^ \t"']+|"[^"]*"|'[^']*')+/g) || [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^--[\w-]+=|^-[ditP]+$|^--(?:rm|interactive|tty|detach|privileged|init|read-only|publish-all)$/.test(arg)) continue;
    if (!/^(?:-[ewvpl]|--(?:name|env|env-file|workdir|volume|mount|publish|label|network|entrypoint|platform|pull|restart|hostname|memory|cpus|security-opt|userns|add-host))$/.test(arg)) return false;
    if (!args[++i] || args[i].startsWith('-')) return false;
  }
  return true;
}
function redactText(input) {
  return input
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, hidden)
    .replace(/((?:proxy-)?authorization["']?\s*:\s*)(?:"[^"]*"|'[^']*'|(?:(?:Bearer|Basic|Digest|Token)\s+)?[^\s,;}"']+)/gi,
      (_, prefix) => prefix + hidden)
    .replace(/((?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^/\s:@]+:)[^@\s/]+@/gi, '$1' + hidden + '@')
    .replace(basicUser, (match, space, option, credentials, offset, text) =>
      /^\d+:\d+$/.test(credentials.replace(/^["']|["']$/g, '')) && containerUser(option, text.slice(0, offset))
        ? match : space + option + hidden)
    .replace(assignment, (_, prefix, old) => prefix + (/^["']/.test(old) ? old[0] + hidden + old[0] : hidden))
    .replace(flag, (_, prefix) => prefix + hidden)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-(?:ant-)?[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[\w-]{12,})\b/g, hidden);
}
const secretKey = new RegExp('^(?:' + secret + '|(?:proxy-)?authorization)$', 'i');
function redact(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) =>
    [redactText(name), secretKey.test(name) ? hidden : redact(item)]));
  return value;
}

module.exports = { redact, privateKeyStart, privateKeyEnd };
