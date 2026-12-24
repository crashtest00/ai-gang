"""Convert a saved alphaXiv-only paper page (argv[1]) to markdown: its abstract, then its body.
With --meta, print the title, published date and authors as JSON instead.

alphaXiv ships the body as compiled MDX (a JavaScript string, `mdxCompiled`, in the
page payload). This parses that code as text, never executes it, and renders:
  - tabs: every tab, in order, under a bold "Tab: <label>" line (nothing stays hidden)
  - images and animated figures: an italic "[Image: <alt text>]" line (media not saved)
  - tables: markdown tables
  - footnotes: numbered list; back-reference arrows dropped
An unknown element is rendered by its children and named on stderr.
The authors' X thread ("From the authors") is a linked post, so it is not included.
"""
import sys, re, json

def payload(html):
    m = re.search(r'mdxCompiled:"((?:[^"\\]|\\.)*)"', html)
    if not m: sys.exit("no mdxCompiled field: not an alphaXiv-only paper page")
    return json.loads('"' + m.group(1) + '"')

class Parser:
    """Recursive descent over the subset of JS that MDX compiles to:
    _jsx(TAG, {key: value, ...}) where value is a string, number, boolean,
    array, object, or another _jsx call. TAG is _components.x, "x", _Fragment or Name."""
    def __init__(s, src): s.s = src; s.i = 0
    def ws(s):
        while s.i < len(s.s) and s.s[s.i] in ' \t\r\n': s.i += 1
    def peek(s, t): s.ws(); return s.s.startswith(t, s.i)
    def eat(s, t):
        s.ws()
        if not s.s.startswith(t, s.i): raise SyntaxError(f"expected {t!r} at {s.i}: {s.s[s.i:s.i+60]!r}")
        s.i += len(t)
    def value(s):
        s.ws(); c = s.s[s.i]
        if c == '"':
            m = re.compile(r'"((?:[^"\\]|\\.)*)"').match(s.s, s.i); s.i = m.end()
            return json.loads(m.group(0))
        if c == '[':
            s.i += 1; out = []
            while not s.peek(']'):
                out.append(s.value())
                if s.peek(','): s.eat(',')
            s.eat(']'); return out
        if c == '{':
            s.i += 1; out = {}
            while not s.peek('}'):
                s.ws()
                m = re.compile(r'"((?:[^"\\]|\\.)*)"|([\w$]+)').match(s.s, s.i); s.i = m.end()
                k = json.loads(m.group(0)) if m.group(1) is not None else m.group(2)
                s.eat(':'); out[k] = s.value()
                if s.peek(','): s.eat(',')
            s.eat('}'); return out
        m = re.compile(r'_jsxs?\(').match(s.s, s.i)
        if m:
            s.i = m.end(); s.ws()
            t = re.compile(r'_components\.([\w$]+)|"([\w-]+)"|([\w$]+)').match(s.s, s.i); s.i = t.end()
            tag = t.group(1) or t.group(2) or t.group(3)
            s.eat(','); props = s.value()
            if s.peek(','):            # optional key argument
                s.eat(','); s.value()
            s.eat(')')
            return {'__tag': tag, **props}
        m = re.compile(r'-?\d+(\.\d+)?|true|false|null|undefined').match(s.s, s.i)
        if m: s.i = m.end(); return m.group(0)
        raise SyntaxError(f"unexpected at {s.i}: {s.s[s.i:s.i+60]!r}")

def body_tree(code):
    i = code.index('return _jsxs(_Fragment') if 'return _jsxs(_Fragment' in code else code.index('return _jsx(_Fragment')
    p = Parser(code); p.i = i + len('return '); return p.value()

unknown = set()
BLOCK = {'p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th', 'imagecaption', 'tab', 'tabs', 'section', 'div'}
def kids(n):
    c = n.get('children', [])
    return c if isinstance(c, list) else [c]
def tag(n): return n.get('__tag') if isinstance(n, dict) else None

def inline(n):
    if isinstance(n, str): return n
    if not isinstance(n, dict): return ''
    t = tag(n); c = ''.join(inline(k) for k in kids(n))
    if t in ('strong', 'b'): return f'**{c}**'
    if t in ('em', 'i'): return f'*{c}*'
    if t == 'code': return f'`{c}`'
    if t == 'a':
        if 'data-footnote-backref' in n: return ''
        if 'data-footnote-ref' in n: return f'[^{c}]'
        return f'[{c}]({n.get("href", "")})'
    if t == 'sup':
        return c
    if t == 'img': return f'[Image: {n.get("alt", "")}]'
    if t == 'br': return '\n'
    if t not in BLOCK | {'span', 'Fragment', '_Fragment', None}: unknown.add(t)
    return c

def cell(n): return re.sub(r'\s+', ' ', inline(n)).strip().replace('|', '\\|')

def table(n):
    rows = []
    def walk(x):
        if not isinstance(x, dict): return
        if tag(x) == 'tr': rows.append([cell(c) for c in kids(x) if tag(c) in ('td', 'th')]); return
        for k in kids(x): walk(k)
    walk(n)
    if not rows: return []
    w = max(len(r) for r in rows); rows = [r + [''] * (w - len(r)) for r in rows]
    out = ['| ' + ' | '.join(rows[0]) + ' |', '|' + '---|' * w] + ['| ' + ' | '.join(r) + ' |' for r in rows[1:]]
    return ['\n'.join(out)]

def blocks(n, depth=0):
    if isinstance(n, str): return [n.strip()] if n.strip() else []
    if not isinstance(n, dict): return []
    t = tag(n)
    if t in ('h1', 'h2', 'h3', 'h4', 'h5', 'h6'):
        if 'sr-only' in str(n.get('className', '')): return []      # hidden "Footnotes" label
        return ['#' * int(t[1]) + ' ' + inline(n).strip()]
    if t == 'p':
        only = [k for k in kids(n) if not (isinstance(k, str) and not k.strip())]
        if len(only) == 1 and tag(only[0]) == 'img': return ['*' + inline(only[0]) + '*']
        x = inline(n).strip(); return [x] if x else []
    if t in ('ul', 'ol'):
        out = []; i = 0
        for k in kids(n):
            if tag(k) != 'li': continue
            i += 1; b = blocks(k, depth + 1)
            first, rest = (b[0], b[1:]) if b else ('', [])
            mark = '- ' if t == 'ul' else f'{i}. '
            out.append('  ' * depth + mark + first + ''.join('\n' + '  ' * (depth + 1) + r for r in rest))
        return ['\n'.join(out)] if out else []
    if t == 'li':
        if all(isinstance(k, str) or tag(k) not in ('p', 'ul', 'ol') for k in kids(n)):
            x = inline(n).strip(); return [x] if x else []
    if t == 'blockquote': return ['> ' + b.replace('\n', '\n> ') for k in kids(n) for b in blocks(k)]
    if t == 'pre': return ['```\n' + inline(n).strip('\n') + '\n```']
    if t == 'hr': return ['---']
    if t == 'table': return table(n)
    if t == 'img': return ['*' + inline(n) + '*']
    if t == 'imagecaption':
        cap = inline({'children': kids(n)}).strip()
        return ['*' + f'[Image: {n.get("alt", "")}]' + '*'] + ([cap] if cap else [])
    if t == 'tab':
        return [f'**Tab: {n.get("label", "")}**'] + [b for k in kids(n) for b in blocks(k, depth)]
    if t == 'section' and 'data-footnotes' in n:
        out = []
        for k in kids(n):
            if tag(k) == 'ol':
                for i, li in enumerate([x for x in kids(k) if tag(x) == 'li'], 1):
                    out.append(f'[^{i}]: ' + ' '.join(blocks(li)).strip())
            else: out += blocks(k)
        return ['Footnotes'] + out if out else []
    if t not in ('tabs', 'section', 'div', 'li', 'Fragment', '_Fragment', 'MDXLayout', None): unknown.add(t)
    return [b for k in kids(n) for b in blocks(k, depth)]

def article(html):
    for m in re.finditer(r'<script type="application/ld\+json">(.*?)</script>', html, re.S):
        try: d = json.loads(m.group(1))
        except ValueError: continue
        if isinstance(d, dict) and d.get('@type') == 'ScholarlyArticle': return d
    return {}

args = [a for a in sys.argv[1:] if a != '--meta']
html = open(args[0], encoding='utf-8', errors='replace').read()
ld = article(html)
if '--meta' in sys.argv:
    print(json.dumps({'title': ld.get('headline'), 'datePublished': ld.get('datePublished'),
                      'authors': [[a.get('name'), (a.get('affiliation') or {}).get('name')] for a in ld.get('author', [])]},
                     ensure_ascii=False, indent=1))
    sys.exit()
head = ['## Abstract', ld['abstract'].strip()] if ld.get('abstract') else []
md = '\n\n'.join(head + blocks(body_tree(payload(html)))) + '\n'
sys.stdout.write(md)
if unknown: print('alphaxiv.py: rendered by children only:', ', '.join(sorted(unknown)), file=sys.stderr)
