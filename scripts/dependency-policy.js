'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('./core');
const { hook, simpleCommands, isShell, deny } = require('./shell');

const registryOpt = ['--registry', '--index', '--index-url', '--extra-index-url', '--default-index', '--source', '-i', '-s'];
function text(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; return ''; }
}
const lines = file => text(file).split(/\r?\n/).map(line => line.trim().replace(/\s+[;#].*$/, '')).filter(line => line && !/^[;#]/.test(line));
const unquote = value => value.trim().replace(/^(['"])(.*)\1$/, '$2');
function setting(file, keys) {
  const pattern = new RegExp('^(?:' + keys + ')\\s*[:=]\\s*(.*)$', 'i');
  return lines(file).map(line => line.match(pattern)?.[1]).filter(Boolean).map(unquote).at(-1);
}
function realPath(value) {
  try { return fs.realpathSync.native(path.resolve(value)); } catch { return path.resolve(value); }
}
function upwards(cwd, root) {
  const dirs = [];
  const rootPath = realPath(root);
  for (let dir = realPath(cwd);; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (dir === rootPath || dir === path.dirname(dir)) return dirs.reverse();
  }
}
function effective(eco, env, root, cwd, tool) {
  const home = os.homedir(), dirs = upwards(cwd, root);
  if (eco === 'npm') {
    const user = env.NPM_CONFIG_USERCONFIG || env.npm_config_userconfig || path.join(home, '.npmrc');
    let npm = setting(user, 'registry'), yarn = setting(path.join(home, '.yarnrc.yml'), 'npmRegistryServer');
    for (const dir of dirs) {
      npm = setting(path.join(dir, '.npmrc'), 'registry') || npm;
      yarn = setting(path.join(dir, '.yarnrc.yml'), 'npmRegistryServer') || yarn;
    }
    const envNpm = env.npm_config_registry || env.NPM_CONFIG_REGISTRY;
    return [tool === 'yarn' ? env.YARN_NPM_REGISTRY_SERVER || yarn || envNpm || npm : envNpm || npm].filter(Boolean);
  }
  if (eco === 'pip') {
    const files = [path.join(home, '.pip', 'pip.conf'), path.join(home, '.config', 'pip', 'pip.conf'),
      path.join(env.APPDATA || home, 'pip', 'pip.ini'), ...dirs.flatMap(dir => ['pip.conf', 'pip.ini'].map(name => path.join(dir, name))),
      ...(env.PIP_CONFIG_FILE ? [env.PIP_CONFIG_FILE] : [])];
    let primary, others;
    for (const file of files) {
      primary = setting(file, 'index-url') || primary;
      others = setting(file, 'extra-index-url') || others;
    }
    return [env.UV_DEFAULT_INDEX && tool === 'uv' ? env.UV_DEFAULT_INDEX : env.PIP_INDEX_URL || primary,
      ...((tool === 'uv' && env.UV_INDEX) || env.PIP_EXTRA_INDEX_URL || others || '').split(/\s+/)]
      .map(value => value?.replace(/^[\w.-]+=(?=https?:)/, '')).filter(Boolean);
  }
  const sources = new Map();
  for (const dir of [path.join(home, '.nuget', 'NuGet'), path.join(env.APPDATA || home, 'NuGet'), ...dirs]) {
    for (const filename of ['NuGet.Config', 'NuGet.config', 'nuget.config']) {
      const section = text(path.join(dir, filename)).replace(/<!--[\s\S]*?-->/g, '').match(/<packageSources\b[^>]*>([\s\S]*?)<\/packageSources>/i)?.[1];
      for (const match of (section || '').matchAll(/<(clear|add|remove)\b([^>]*)\/?>/gi)) {
        const [, tag, attrs] = match, key = attrs.match(/\bkey\s*=\s*(['"])(.*?)\1/i)?.[2], value = attrs.match(/\bvalue\s*=\s*(['"])(.*?)\1/i)?.[2];
        if (tag.toLowerCase() === 'clear') sources.clear();
        else if (tag.toLowerCase() === 'remove') sources.delete(key);
        else if (key && value) sources.set(key, value);
      }
    }
  }
  return [...sources.values()];
}
function install(name, args) {
  const [verb, ...rest] = args;
  if (/^(?:npm|pnpm|yarn|bun)$/.test(name) && (/^(?:install|i|add|ci)$/.test(verb) || name === 'yarn' && !verb)) return ['npm', rest];
  if (/^(?:pip[23]?|poetry|uv)$/.test(name)) {
    if (verb === 'pip' && name === 'uv') return install('uv', rest);
    if (/^(?:install|add)$/.test(verb)) return ['pip', rest];
  }
  if (/^python(?:[23](?:\.\d+)?)?$/.test(name) && verb === '-m' && /^pip[23]?$/.test(rest[0])) return install(rest[0], rest.slice(1));
  if (name === 'dotnet' && verb === 'add') {
    const at = rest.indexOf('package');
    if (at === 0 || at === 1) return ['nuget', rest.slice(at + 1)];
  }
  if (name === 'nuget' && verb === 'install') return ['nuget', rest];
  return null;
}
const valueOpts = ['--version', '-v', '--prefix', '--workspace', '-w', '--cache', '--target', '-t', '--outputdirectory',
  '--framework', '-f', '--project', '--directory', '--group', '--platform', '--python', '--configfile'];
function assess(command, policy, root, cwd) {
  if (command.name === 'npm' && /^(?:install|i|add|ci)$/.test(command.args[0]) &&
      command.args.length === 2 && command.args[1] === '--help') return '';
  const found = install(command.name, command.args);
  if (!found) return '';
  const [eco, args] = found;
  const re = new RegExp(policy.registryPattern, 'i');
  const matches = value => c.registryMatches(value.replace(/^[\w.-]+=(?=https?:)/, ''), re);
  const specs = [], env = { ...process.env, ...command.env };
  let ends = false, requirementFile = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i], equal = arg.indexOf('='), option = equal >= 0 ? arg.slice(0, equal) : arg;
    if (!ends && arg === '--') { ends = true; continue; }
    if (!ends && registryOpt.includes(option)) {
      const value = equal >= 0 ? arg.slice(equal + 1) : args[++i];
      if (!value || !matches(value)) return 'Explicit registry/index/source is outside the allowed registry. ' + policy.hint;
    } else if (!ends && /^(?:-r|-c|--requirements?|--constraint)$/.test(option) && eco === 'pip') {
      requirementFile = true;
      if (equal < 0) i++;
    } else if (!ends && valueOpts.includes(option) && equal < 0) i++;
    else if (ends || !arg.startsWith('-')) specs.push(arg);
  }
  const packages = [];
  for (const spec of specs) {
    const match = eco === 'npm'
      ? spec.match(/^((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:@([\w.*+~^<>=| -]+))?$/)
      : spec.match(/^([a-z0-9][a-z0-9_.-]*)(?:\[[\w,.-]+\])?(?:[<>=~!][\w.*+<>=~!;, -]*)?$/i);
    if (!match || /(?:^|@)(?:git|github|gitlab|bitbucket|http|file|link|workspace|npm):|(?:\.tgz|\.tar(?:\.gz)?|\.zip|\.whl|\.nupkg)$/i.test(spec)) {
      return 'Direct URL, Git, path and archive dependencies are not allowed; use an approved named package or ask the developer to update dependencyPolicy.';
    }
    packages.push(match[1]);
  }
  const registries = effective(eco, env, root, cwd, command.name);
  if (registries.length && registries.every(matches)) return '';
  if (!requirementFile && packages.length && packages.every(name => c.packageApproved(name, policy.approved[eco]))) return '';
  return 'Use the allowed default registry or named approved ' + eco + ' packages. ' + policy.hint;
}
hook(({ tool_name: tool, tool_input: input = {} }, cwd, activeRoot, state) => {
  if (!isShell(tool)) return;
  const root = activeRoot || c.repoRoot(cwd) || cwd;
  const policy = c.loadConfig(root).dependencyPolicy;
  if (!policy.enabled || policy.scope === 'workflow' && (!activeRoot || state.phase === 'reported')) return;
  try {
    for (const command of simpleCommands(input.command || '', tool === 'PowerShell')) {
      const problem = assess(command, policy, root, cwd);
      if (problem) return deny(problem);
    }
  } catch (error) {
    return deny('dependency policy error, denied for safety: ' + error.message + '; ask the developer to review kodforge.config.json, then retry.');
  }
}, { onError: 'deny' });
