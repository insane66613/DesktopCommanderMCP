// Conservative declaration scanner: masks comments, quoted strings, regex and template text.
export function maskNonCode(source: string): string {
  const out: string[] = [];
  let mode: string = 'code', regexClass = false, prev = '';
  const mark = (c: string) => (c === '\n' || c === '\r') ? c : ' ';
  for (let i = 0; i < source.length; i++) {
    const c = source[i], n = source[i + 1] ?? '';
    if (mode === 'line') {
      out.push(mark(c));
      if (c === '\n') mode = 'code';
      continue;
    }
    if (mode === 'block') {
      if (c === '*' && n === '/') { out.push(' ', ' '); i++; mode = 'code'; }
      else out.push(mark(c));
      continue;
    }
    if (mode === 'quote1' || mode === 'quote2' || mode === 'template' || mode === 'regex') {
      if (c === '\\' && n) { out.push(' ', mark(n)); i++; continue; }
      if (mode === 'regex') {
        if (c === '[') regexClass = true;
        if (c === ']') regexClass = false;
        if (c === '/' && !regexClass) mode = 'code';
        if (c === '\n') mode = 'code';
      } else if ((mode === 'quote1' && c === "'") ||
                 (mode === 'quote2' && c === '"') ||
                 (mode === 'template' && c === '`')) {
        mode = 'code';
      }
      out.push(mark(c));
      continue;
    }
    if (c === '/' && n === '/') { out.push(' ', ' '); i++; mode = 'line'; continue; }
    if (c === '/' && n === '*') { out.push(' ', ' '); i++; mode = 'block'; continue; }
    if (c === "'") { out.push(' '); mode = 'quote1'; continue; }
    if (c === '"') { out.push(' '); mode = 'quote2'; continue; }
    if (c === '`') { out.push(' '); mode = 'template'; continue; }
    if (c === '/' && (/[=(:,!?[{};>]/.test(prev) ||
        /(?:^|[^A-Za-z0-9_$])(?:return|throw|case|yield)\s*$/.test(out.slice(-18).join('')))) {
      out.push(' '); mode = 'regex'; regexClass = false; continue;
    }
    out.push(c);
    if (!/\s/.test(c)) prev = c;
  }
  return out.join('');
}
