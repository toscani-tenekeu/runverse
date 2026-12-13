// Puts the Databases panel's .env snippet into an existing .env (same rules as the API's mergeDotenv):
// keys already there, even commented out like Laravel's "# DB_HOST=127.0.0.1", are replaced in place;
// the others go into the marked block at the end.
const START = '# >>> runverse databases';
const END = '# <<< runverse databases';

export function mergeEnv(current: string, snippet: string): string {
  const vars = snippet.split('\n').filter(l => /^[A-Z][A-Z0-9_]*=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)] as const);
  const value = new Map(vars);
  const head = snippet.split('\n')[0];
  let text = current.replace(/\n?# >>> runverse databases[^\n]*\n[\s\S]*?# <<< runverse databases\n?/, '\n');
  const done = new Set<string>();
  text = text.split('\n').map(line => {
    const m = /^\s*#?\s*([A-Z][A-Z0-9_]*)\s*=/.exec(line);
    if (!m || !value.has(m[1]) || done.has(m[1])) return line;
    done.add(m[1]);
    return `${m[1]}=${value.get(m[1])}`;
  }).join('\n').replace(/\n+$/, '');
  const rest = vars.filter(([k]) => !done.has(k));
  if (rest.length) text += `${text ? '\n\n' : ''}${head.startsWith(START) ? head : START}\n${rest.map(([k, v]) => `${k}=${v}`).join('\n')}\n${END}`;
  return text + '\n';
}
