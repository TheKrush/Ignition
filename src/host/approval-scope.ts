// A vocabulary of public syntax, not a list of permitted commands. No argument
// text, filenames, identifiers or arbitrary option names cross this boundary.
const words = new Set((
  'git status diff log show branch add commit restore checkout switch pull push fetch config ' +
  'rev parse ls files tree stash list remote merge rebase reset clean tag clone init grep blame ' +
  'worktree describe cat file check ignore update index name hash object symbolic ref for each ' +
  'short porcelain oneline stat only cached staged no pager all hidden force recursive global ' +
  'local system version help quiet format pretty patch dry run verify head ' +
  'select get content child item test path set remove copy move new where sort table out invoke ' +
  'expression command web request rest method start process first last skip property literal ' +
  'filter recurse depth raw total count tail error action what if confirm encoding ' +
  'rg curl ssh npm install exec node powershell pwsh python dotnet build read write ' +
  'src lib tests docs scripts public dist bin assets ts tsx js jsx json md txt css py ps1'
).split(' '));

const withheld = '[withheld]';
const truncated = '[truncated]';
const placeholders = new Set(['<arg>', '<name>', '<number>', '<option>', '<operation>']);
const syntax = new Set([' ', '/', '\\', '.', '-', '--', '*', '?', '<drive>:', 'C', "'", '"']);
const extensions = new Set('ts tsx js jsx json md txt css py ps1'.split(' '));
const directories = new Set('src lib test tests docs scripts public dist bin assets'.split(' '));
const sensitive = /(?:authorization|cookie|bearer|password|passwd|pwd|secret|token|credential|api[-_ ]?key|private[-_ ]?key|access[-_ ]?key|github_pat|gh[pousr]_|(?:sk|rk|pk|xox[baprs])[-_]|AKIA|AIza|eyJ|[a-z0-9_+=-]{32,}|[=:@$]|[\x00-\x1f\x7f-\uffff])/i;

function publicWord(word: string): boolean {
  if (words.has(word)) return true;
  const parts = word.match(/[A-Z][a-z]+/g);
  return !!parts && parts.join('') === word && parts.every(part => words.has(part.toLowerCase()));
}

/** Only fixed vocabulary, punctuation and placeholders can be loaded or displayed. */
function checked(value: unknown): string | undefined {
  if (value === withheld || value === truncated) return value;
  if (typeof value !== 'string' || !value.length || value.length > 256 || /[^ -~]/.test(value)) return;
  const atoms = value.match(/<[^>]*>:?|[a-zA-Z]+|--|./g);
  if (!atoms || atoms.join('') !== value || !atoms.every(a => syntax.has(a) || placeholders.has(a) || publicWord(a))) return;
  return value;
}

// A stored scope must be reproducible by the same projection. Substitution
// gives placeholders harmless input values, never authority to inject words.
export function readScope(value: unknown, action = 'shell'): string | undefined {
  const label = checked(value);
  if (!label || label === withheld || label === truncated) return label;
  const sample = label.replaceAll('<drive>:', 'D:').replaceAll('<name>', 'private')
    .replaceAll('<arg>', 'private').replaceAll('<number>', '1')
    .replaceAll('<option>', '--private').replaceAll('<operation>', 'private');
  return scope(sample, action) === label ? label : undefined;
}

function pathShape(value: string): string {
  if (/^[A-Za-z]:[/\\]/.test(value)) return '<drive>:' + pathShape(value.slice(2));
  return value.split(/([/\\*?])/).map(part => {
    if (!part || /^[*/\\?]$/.test(part) || part === '.' || part === '..') return part;
    const extension = part.match(/\.([a-z]+)$/);
    const suffix = extension && extensions.has(extension[1]) ? extension[0] : '';
    const stem = part.slice(0, part.length - suffix.length);
    return (directories.has(stem) ? stem : stem ? '<name>' : '') + suffix;
  }).join('');
}

export function scope(value: unknown, action: string): string {
  if (typeof value !== 'string' || value.length > 4096 || !value.trim()) return withheld;
  // Check the entire bounded input before projecting any part of it.
  const path = action === 'read' || action === 'edit' || action === 'external_directory';
  if (sensitive.test(value.replace(/(^|[ '"\u0009])[A-Za-z]:([/\\])/g, '$1$2')) || /[`;&|<>()[\]{}!%]/.test(value)) return withheld;
  if (value.length > 256) return truncated;
  if (path) return /['"]/.test(value) ? withheld : checked(pathShape(value)) ?? truncated;
  if (action !== 'shell') return withheld;
  // Accept only whole, simply quoted arguments. Mixed or escaped quoting is ambiguous.
  const tokens = value.trim().match(/"[^"]*"|'[^']*'|[^ '"]+/g) ?? [];
  if (tokens.join(' ') !== value.trim().replace(/ +/g, ' ')) return withheld;
  // A public word in a value position is still a private value. Only the
  // executable and a recognized command slot may contribute bare words.
  let command = tokens[0] === 'git' || tokens[0] === 'npm';
  let options = true;
  let argument = false;
  const result = tokens.map((token, i) => {
    const isValue = argument;
    argument = false;
    const isOption = options && !isValue && token.startsWith('-');
    // An unknown global switch may take a value. Never guess the next word
    // is a subcommand. Keep the argument and wildcard positions instead.
    if (command && isOption && !/^(?:-C|--(?:no-pager|paginate|bare|literal-pathspecs|no-optional-locks))$/.test(token)) command = false;
    const operation = i === 0 || (command && !isOption && !isValue);
    if (i > 0 && operation) command = false;
    if (isOption && token === '--') options = false;
    if (isOption && /^(-C|-c|--(git-dir|work-tree|namespace|config-env)|-(literalpath|path|first|last|skip|property|filter|depth|totalcount|tail|erroraction|encoding))$/i.test(token)) argument = true;
    if (/^['"]/.test(token)) {
      const body = token.slice(1, -1);
      const shape = /[*?\/\\]/.test(body) ? pathShape(body) : '<arg>';
      return token[0] + shape + token[0];
    }
    if (/^\d+$/.test(token)) return '<number>';
    if (token === '*' || token === '?' || /[*?\/\\]/.test(token)) return pathShape(token);
    if (isOption && /^--?[a-zA-Z]+(?:-[a-zA-Z]+)*$/.test(token)) {
      const option = token.replace(/^--?/, '');
      if (token === '-C' || option.split('-').every(publicWord)) return token;
      return '<option>';
    }
    if (isOption && token === '--') return token;
    if (operation && token.split('-').every(publicWord)) return token;
    return operation ? '<operation>' : '<arg>';
  }).join(' ');
  return checked(result) ?? truncated;
}
