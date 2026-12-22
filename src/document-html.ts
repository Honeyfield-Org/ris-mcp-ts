import { parse, serializeOuter, type DefaultTreeAdapterTypes as Tree } from 'parse5';

export interface SourceHeading {
  level: number;
  label: string;
  /** Only the first line is used to locate a multiline heading in the text. */
  key: string;
}

const blocks = new Set(
  (
    'address article aside blockquote dd div dl dt fieldset figcaption figure footer form ' +
    'h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tbody tfoot thead tr ul'
  ).split(' '),
);

function hasClass(element: Tree.Element, name: string): boolean {
  return element.attrs.some(
    (attr) => attr.name === 'class' && attr.value.split(/\s+/).includes(name),
  );
}

/** Iterative depth-first walk. A false result skips the entire subtree. */
function walk(
  roots: Tree.ChildNode[],
  enter: (node: Tree.ChildNode) => boolean,
  leave?: (element: Tree.Element) => void,
): void {
  const stack = [{ nodes: roots, index: 0, parent: undefined as Tree.Element | undefined }];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.index === frame.nodes.length) {
      stack.pop();
      if (frame.parent) leave?.(frame.parent);
      continue;
    }
    const node = frame.nodes[frame.index++];
    if (enter(node) && 'tagName' in node) {
      stack.push({ nodes: node.childNodes, index: 0, parent: node });
    }
  }
}

/**
 * Keep the law and its version warning in page order (#94). Version navigation
 * has no identifying attributes. Skipping selected subtrees prevents double
 * inclusion of nested documentContent blocks (#103).
 */
function selectContent(
  document: Tree.Document,
): { kept: Tree.Element[]; pageTitle: string | null } | null {
  const kept: Tree.Element[] = [];
  let found = false;
  let pageTitle: string | null = null;
  walk(document.childNodes, (node) => {
    if (!('tagName' in node)) return false;
    const parent = node.parentNode;
    if (node.tagName === 'title' && parent?.nodeName === 'head') {
      pageTitle =
        node.childNodes
          .map((n) => ('value' in n ? n.value : ''))
          .join('')
          .trim() || null;
    }
    if (hasClass(node, 'documentContent')) {
      found = true;
    } else if (!(
      hasClass(node, 'Warning') &&
      parent &&
      'tagName' in parent &&
      hasClass(parent, 'document')
    )) {
      return true;
    }
    kept.push(node);
    return false;
  });
  return found ? { kept, pageTitle } : null;
}

/** HTML-only helper. The rendering path works directly on nodes. */
export function scopeRisContent(html: string): { html: string; pageTitle: string | null } {
  const scope = html.includes('documentContent') ? selectContent(parse(html)) : null;
  return scope
    ? {
        html: scope.kept.map((node) => serializeOuter(node)).join('\n'),
        pageTitle: scope.pageTitle,
      }
    : { html, pageTitle: null };
}

/** One HTML parse for the text and all source headings, without DOM mutations. */
export function readDocumentHtml(
  html: string,
  scopePage = true,
): { text: string; headings: SourceHeading[]; pageTitle: string | null } {
  const document = parse(html);
  const scope = scopePage && html.includes('documentContent') ? selectContent(document) : null;
  const parts: string[] = [];
  const headings: SourceHeading[] = [];
  let heading: string[] | undefined;
  let rows = 0;
  let cells = 0;

  // Heading labels see only source text and br. Synthetic block boundaries and
  // marker spaces belong to the rendering alone. Preserve non-breaking spaces.
  function append(text: string): void {
    heading?.push(text);
    parts.push(rows ? text.replace(/[\r\n]+/g, ' ') : text);
  }

  function enter(node: Tree.ChildNode): boolean {
    if ('value' in node) append(node.value);
    if (!('tagName' in node)) return false;
    const tag = node.tagName;
    // .onlyScreenreader is the sole source of § numbers on consolidated laws.
    if (tag === 'head' || tag === 'style' || tag === 'script' || hasClass(node, 'sr-only'))
      return false;
    if (tag === 'br') append('\n');
    if (/^h[1-6]$/.test(tag)) heading = [];
    if (blocks.has(tag)) parts.push(cells || rows ? ' ' : '\n');
    if (tag === 'tr') rows++;
    if (tag === 'td' || tag === 'th') cells++;
    return true;
  }

  function leave(node: Tree.Element): void {
    const tag = node.tagName;
    if (heading && /^h[1-6]$/.test(tag)) {
      const lines = heading
        .join('')
        .split('\n')
        .map((s) => s.replace(/[ \t]+/g, ' ').trim())
        .filter(Boolean);
      if (lines.length)
        headings.push({ level: Number(tag[1]), label: lines.join(' '), key: lines[0] });
      heading = undefined;
    }
    if (tag === 'tr') rows--;
    if (tag === 'td' || tag === 'th') {
      cells--;
      parts.push(' ');
    }
    if (blocks.has(tag)) parts.push(cells || rows ? ' ' : '\n');
    // General inline spacing would split words that span multiple RIS elements.
    if (hasClass(node, 'Absatzzahl')) parts.push(' ');
  }

  if (scope) {
    for (const element of scope.kept) {
      if (parts.length) parts.push('\n');
      walk([element], enter, leave);
    }
  } else {
    walk(document.childNodes, enter, leave);
  }
  const text = parts
    .join('')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, headings, pageTitle: scope?.pageTitle ?? null };
}
