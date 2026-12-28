// Gjør om prosent til et sted KOReader kan åpne (xpointer), f.eks. /body/DocFragment[9]/body/div/p[14]
// DocFragment-nummeret er filens plass i leserekkefølgen (spine).
const path = require('path').posix;
const JSZip = require('jszip');

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const BLOCK = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'section', 'article', 'pre', 'td', 'dd', 'dt']);
const attr = (tag, name) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag)?.slice(1).find(v => v !== undefined);
const unescape = s => String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");

// Avsnittene i én XHTML-fil, med hvor mange tegn som kommer foran hvert av dem
function outline(html) {
  const m = /<body\b[^>]*>/i.exec(html);
  if (!m) return { blocks: [], length: 0 };
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([a-zA-Z][\w:.-]*)((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>|([^<]+)/g;
  re.lastIndex = m.index + m[0].length;
  const stack = [{ name: 'body', path: '', kids: {} }], blocks = [];
  let length = 0, skip = 0, t;
  while ((t = re.exec(html))) {
    if (t[5]) {
      const n = skip ? 0 : t[5].replace(/\s+/g, ' ').trim().length;
      if (n) {
        const block = [...stack].reverse().find(e => BLOCK.has(e.name));
        if (block && !block.used) { block.used = true; blocks.push({ path: block.path, at: length }); }
        length += n;
      }
      continue;
    }
    if (!t[2]) continue;
    const name = t[2].toLowerCase();
    if (t[1]) {
      const i = stack.findLastIndex(e => e.name === name);
      if (i <= 0) { if (name === 'body') break; continue; }
      for (const e of stack.splice(i)) if (e.name === 'script' || e.name === 'style') skip--;
      continue;
    }
    const parent = stack[stack.length - 1];
    parent.kids[name] = (parent.kids[name] || 0) + 1;
    if (t[4] || VOID.has(name)) continue;
    if (name === 'script' || name === 'style') skip++;
    stack.push({ name, path: `${parent.path}/${name}[${parent.kids[name]}]`, kids: {} });
  }
  return { blocks, length };
}

async function readEpub(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const read = async name => (await zip.file(name)?.async('string')) || '';
  const opfPath = unescape(attr(/<rootfile\b[^>]*>/i.exec(await read('META-INF/container.xml'))?.[0] || '', 'full-path') || '');
  const opf = (await read(opfPath)).replace(/<!--[\s\S]*?-->/g, '');
  const items = new Map([...opf.matchAll(/<(?:\w+:)?item\b[^>]*>/gi)].map(m => [attr(m[0], 'id'), attr(m[0], 'href')]));
  const files = [];
  for (const m of opf.matchAll(/<(?:\w+:)?itemref\b[^>]*>/gi)) {
    const href = items.get(attr(m[0], 'idref'));
    if (!href) continue; // hoppes også over av lesemotoren
    let name = path.join(path.dirname(opfPath), unescape(href).split('#')[0]);
    if (!zip.file(name)) try { name = decodeURIComponent(name); } catch (_) {}
    files.push(outline(await read(name)));
  }
  return files;
}

function xpointerAt(files, percent) {
  const total = files.reduce((n, f) => n + f.length, 0);
  if (!total) return null;
  let rest = total * Math.max(0, Math.min(100, percent)) / 100;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (rest >= f.length && files.slice(i + 1).some(x => x.length)) { rest -= f.length; continue; }
    const b = f.blocks.findLast(x => x.at <= rest);
    return `/body/DocFragment[${i + 1}]/body${b ? b.path : ''}`;
  }
  return null;
}

module.exports = { readEpub, xpointerAt };
