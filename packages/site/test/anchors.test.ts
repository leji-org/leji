import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fragmentFindings, headingIds } from '../src/anchors.ts';

// The fragment gate's two readings, on snippets, and the gate itself, run over builds
// made for it. A same-page link has to name an id on its page, and a translated
// specification document page has to carry its English page's heading ids in order;
// either failure fails the build naming the route.

const fragments = (html: string) => fragmentFindings(html, { route: '/fixture/' }).map((found) => found.fragment);

test('a fragment that names an id on the page is not a finding', () => {
   assert.deepEqual(fragments('<h2 id="requirements">Requirements</h2><a href="#requirements">see</a>'), []);
   // The id may sit on any element, and the link may carry other attributes first.
   assert.deepEqual(fragments('<main id="content"></main><a class="skip" href="#content">Skip</a>'), []);
});

test('a fragment that names no id on the page is a finding naming the route and the fragment', () => {
   assert.deepEqual(
      fragmentFindings('<h2 id="requirements">R</h2><a href="#no-such-heading">x</a>', { route: '/xx/' }),
      [{ route: '/xx/', fragment: 'no-such-heading' }],
   );
   // An id that differs by a letter is no match, and every dangling link is reported.
   assert.deepEqual(fragments('<h2 id="requirement">R</h2><a href="#requirements">a</a><a href="#gone">b</a>'), [
      'requirements',
      'gone',
   ]);
});

test('a percent-encoded fragment matches the id it decodes to', () => {
   assert.deepEqual(fragments('<h2 id="yêu-cầu">Yêu cầu</h2><a href="#y%C3%AAu-c%E1%BA%A7u">x</a>'), []);
   assert.deepEqual(fragments('<h2 id="yêu-cầu">Yêu cầu</h2><a href="#y%C3%AAu">x</a>'), ['y%C3%AAu']);
});

test('only what a reader can follow is read', () => {
   // A bare `#` names nothing; a link written in a script or a comment is not a link,
   // and an id written in one is not on the page.
   assert.deepEqual(fragments('<a href="#">top</a>'), []);
   assert.deepEqual(fragments('<script>el.innerHTML = \'<a href="#later">x</a>\';</script>'), []);
   assert.deepEqual(fragments('<!-- <h2 id="old"></h2> --><a href="#old">x</a>'), ['old']);
   // A link to another page's fragment is that page's business.
   assert.deepEqual(fragments('<a href="/spec/#requirements">x</a>'), []);
});

test('a link is read however HTML lets its attribute be written', () => {
   // Single-quoted and unquoted values are links like any other.
   assert.deepEqual(fragments("<a href='#missing'>x</a><a class=skip href=#gone>y</a>"), ['missing', 'gone']);
   assert.deepEqual(fragments("<h2 id='kept'>K</h2><a href=#kept>x</a>"), []);
});

test('character references in an id or a fragment are decoded before they are compared', () => {
   assert.deepEqual(fragments('<h2 id="a&amp;b">A and B</h2><a href="#a%26b">x</a>'), []);
   assert.deepEqual(fragments('<h2 id="a&#38;b">A and B</h2><a href="#a&#x26;b">x</a>'), []);
});

test('an id inside a template is not on the page', () => {
   assert.deepEqual(fragments('<template><h2 id="later">L</h2></template><a href="#later">x</a>'), ['later']);
});

test("an attribute value is decoded by HTML's rules for attributes", () => {
   // Every named reference, not only the five most pages carry.
   assert.deepEqual(fragments('<a href="&num;missing">x</a>'), ['missing']);
   // A numeric reference in the C1 range is the character HTML maps it to: `&#128;` is
   // the euro sign, which the link writes percent-encoded.
   assert.deepEqual(fragments('<h2 id="&#128;">E</h2><a href="#%E2%82%AC">x</a>'), []);
});

test('an unquoted value ends at HTML whitespace and nowhere else', () => {
   // A no-break space is part of the value, so the whole id is on the page.
   const html = '<h2 id=a\u00a0b>A</h2><a href="#a%C2%A0b">x</a>';
   assert.deepEqual(headingIds(html), ['a\u00a0b']);
   assert.deepEqual(fragments(html), []);
});

test('a template nested in a template is inert with it, and a template- element is not a template', () => {
   assert.deepEqual(
      fragments(
         '<template><template><p id="inner"></p></template><h2 id="after-inner">A</h2></template>' +
            '<a href="#after-inner">x</a><a href="#inner">y</a>',
      ),
      ['after-inner', 'inner'],
   );
   assert.deepEqual(fragments('<template-card><h2 id="card">C</h2></template-card><a href="#card">x</a>'), []);
   // Scripts and styles end their names the same way.
   assert.deepEqual(
      fragments(
         '<script-panel><h2 id="a">A</h2></script-panel><style-guide><h2 id="b">B</h2></style-guide><a href="#a">x</a><a href="#b">y</a>',
      ),
      [],
   );
});

test("a comment opener inside a script is the script's text, and the page goes on after it", () => {
   assert.deepEqual(fragments('<script>s = "<!--";</script><h2 id="after">A</h2><a href="#after">x</a>'), []);
});

test('an empty comment ends where HTML ends it, and the page goes on after it', () => {
   // The heading after the empty comment is on the page: a comment that ran on would
   // swallow the heading and the link together, which would also give no finding.
   assert.deepEqual(headingIds('<!--><h2 id="a">A</h2><a href="#a">x</a>'), ['a']);
   assert.deepEqual(headingIds('<!---><h2 id="b">B</h2>'), ['b']);
   assert.deepEqual(fragments('<!--><h2 id="a">A</h2><a href="#a">x</a>'), []);
   assert.deepEqual(fragments('<!---><h2 id="b">B</h2><a href="#b">x</a><!-- --><a href="#c">y</a>'), ['c']);
});

test("a script inside a comment is the comment's text", () => {
   // Its id and its link are commented out with it.
   assert.deepEqual(
      fragments('<!-- <script></script><h2 id="gone">G</h2><a href="#nope">y</a> --><a href="#gone">x</a>'),
      ['gone'],
   );
   // A script start tag left open inside a comment ends with the comment.
   assert.deepEqual(fragments('<!-- <script> --><h2 id="kept">K</h2><a href="#kept">x</a>'), []);
});

test('a quoted attribute value is text, whatever it spells', () => {
   // Attribute values may carry a literal `<`, so neither opens a comment or a template.
   for (const value of ['<!--', '<template>']) {
      const html = `<div title="${value}"></div><h2 id="kept">K</h2><a href="#gone">x</a>`;
      assert.deepEqual(headingIds(html), ['kept']);
      assert.deepEqual(fragments(html), ['gone']);
   }
});

test('a comment also ends at --!>', () => {
   assert.deepEqual(fragments('<!-- note --!><a href="#missing">x</a>'), ['missing']);
});

test('a script holding <!-- and then <script> does not end at its first </script>', () => {
   // HTML's double-escaped script state: the first end tag inside it returns to the
   // escaped state rather than ending the script, so the heading is part of the script;
   // the `-->` and the second end tag close it.
   const html = '<script><!--<script></script><h2 id="ghost">G</h2>--></script><a href="#ghost">x</a>';
   assert.deepEqual(headingIds(html), []);
   assert.deepEqual(fragments(html), ['ghost']);
});

test('a text-only element inside a template holds the template end tag as text', () => {
   const html = '<template><textarea></template></textarea><h2 id="hidden">H</h2></template><a href="#hidden">x</a>';
   assert.deepEqual(headingIds(html), []);
   assert.deepEqual(fragments(html), ['hidden']);
});

test("a title's content is text, never tags", () => {
   assert.deepEqual(fragments('<title><a href="#nowhere"></a><h2 id="t"></h2></title><a href="#t">x</a>'), ['t']);
});

test("an xmp element's content is text, never tags", () => {
   assert.deepEqual(fragments('<xmp><a href="#nowhere"></a><h2 id="x"></h2></xmp><a href="#x">x</a>'), ['x']);
});

test('a character that lowercases to more than one moves no position', () => {
   // `İ` lowercases to two code points; only ASCII letters fold, so the style's end, the
   // heading and the link after it are found where they are.
   const html = `${'İ'.repeat(30)}<style>p{}</style><h2 id="after">A</h2><a href="#gone">x</a>`;
   assert.deepEqual(headingIds(html), ['after']);
   assert.deepEqual(fragments(html), ['gone']);
});

test('a NUL in an attribute value is U+FFFD and a CR anywhere is a line feed, as HTML reads them', () => {
   assert.deepEqual(fragments('<h2 id="a\0b">A</h2><a href="#a%EF%BF%BDb">x</a>'), []);
   assert.deepEqual(fragments('<h2 id="a\rb">A</h2><a href="#a%0Ab">x</a>'), []);
   assert.deepEqual(fragments('<h2 id="a\r\nb">A</h2><a href="#a%0Ab">x</a>'), []);
});

test('a bogus comment runs to the next > and holds no tags', () => {
   const html = '<?x <h2 id="ghost"> ><a href="#ghost">x</a>';
   assert.deepEqual(headingIds(html), []);
   assert.deepEqual(fragments(html), ['ghost']);
   // An end tag opener followed by anything but a letter opens one too; `</>` is nothing.
   assert.deepEqual(fragments('</ 1 <h2 id="c">><a href="#c">x</a>'), ['c']);
   assert.deepEqual(fragments('</><h2 id="d">D</h2><a href="#d">x</a>'), []);
});

test('a doctype before the page leaves the page as it is', () => {
   const html = '<!DOCTYPE html><html><body><h2 id="a">A</h2><a href="#a">x</a></body></html>';
   assert.deepEqual(headingIds(html), ['a']);
   assert.deepEqual(fragments(html), []);
});

test('heading ids are the h2-h4 ids in document order', () => {
   const html = [
      '<h1 id="title">Title</h1>',
      '<h2 class="x" id="participation">P</h2>',
      '<h3 id="nested">N</h3>',
      '<h2>No id</h2>',
      '<h4 id="deep">D</h4>',
      '<h5 id="deeper">E</h5>',
      '<header id="band"></header>',
   ].join('');
   assert.deepEqual(headingIds(html), ['participation', 'nested', '', 'deep']);
});

test('a heading with no id keeps its position as an empty id', () => {
   assert.deepEqual(headingIds('<h2 id="first">F</h2><h3>Extra</h3><h2 id="second">S</h2>'), ['first', '', 'second']);
});

// The gate, run over builds made for it.
const script = path.resolve(
   path.dirname(fileURLToPath(import.meta.url)),
   '..',
   '..',
   '..',
   'scripts',
   'site-anchors.ts',
);
const temps: string[] = [];

after(() => {
   for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function page(body: string): string {
   return `<!DOCTYPE html><html><head><title>x</title></head><body><a href="#content">Skip</a><main id="content">${body}</main></body></html>`;
}

const CONTEXT_LAYER = '<h1>The Context Layer</h1><h2 id="participation">P</h2><h2 id="requirements">R</h2>';

/** An English specification with one document, and its Vietnamese translation. */
function build(overrides: Record<string, string | null> = {}): string {
   const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-anchors-'));
   temps.push(root);
   const pages: Record<string, string | null> = {
      'index.html': page('<p>Leji</p>'),
      'spec/index.html': page('<h1>The Leji Specification</h1><h2 id="vocabulary">V</h2>'),
      'spec/context-layer/index.html': page(CONTEXT_LAYER),
      'vi/spec/context-layer/index.html': page(
         '<h1>Lớp ngữ cảnh</h1><h2 id="participation">T</h2><h2 id="requirements">Y</h2><a href="#requirements">x</a>',
      ),
      ...overrides,
   };
   for (const [rel, html] of Object.entries(pages)) {
      if (html === null) continue;
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), html);
   }
   return root;
}

function run(dist: string) {
   const result = spawnSync(process.execPath, [script, dist], { encoding: 'utf8' });
   return { ...result, findings: result.stderr.split('\n').filter((line) => line.startsWith('/')) };
}

test('a clean build passes with both readings summarized', () => {
   const result = run(build());
   assert.equal(result.status, 0, result.stderr);
   assert.deepEqual(result.stdout.trim().split('\n'), [
      'site anchors: 4 built pages read, 0 fragment(s) naming no id',
      'id parity: 1 translated document page(s) paired with their English pages, 0 finding(s)',
   ]);
});

test('a dangling fragment fails the build naming the route and the fragment', () => {
   const result = run(build({ 'quickstart/index.html': page('<a href="#step-9">step 9</a>') }));
   assert.equal(result.status, 1);
   assert.deepEqual(result.findings, ['/quickstart/: fragment #step-9 names no id on this page']);
});

test('a translated heading id other than the English one fails naming the position and both ids', () => {
   const result = run(
      build({
         'vi/spec/context-layer/index.html': page('<h2 id="participation">T</h2><h2 id="yêu-cầu">Y</h2>'),
      }),
   );
   assert.equal(result.status, 1);
   assert.deepEqual(result.findings, [
      '/vi/spec/context-layer/: heading 2 (h2-h4) has id "yêu-cầu" where /spec/context-layer/ has "requirements"',
   ]);
});

test('a translated heading with no id where the English one has an id fails naming the position', () => {
   const result = run(build({ 'vi/spec/context-layer/index.html': page('<h2 id="participation">T</h2><h2>Y</h2>') }));
   assert.equal(result.status, 1);
   assert.deepEqual(result.findings, [
      '/vi/spec/context-layer/: heading 2 (h2-h4) has no id where /spec/context-layer/ has "requirements"',
   ]);
});

test('a translated document page with no English counterpart fails while the English specification is built', () => {
   const result = run(build({ 'vi/spec/governance/index.html': page('<h2 id="access-boundary">R</h2>') }));
   assert.equal(result.status, 1);
   assert.deepEqual(result.findings, [
      '/vi/spec/governance/: no English page /spec/governance/ to take heading ids from',
   ]);
});

test('a build with no pages fails rather than passing on nothing', () => {
   const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'leji-anchors-'));
   temps.push(empty);
   const result = run(empty);
   assert.equal(result.status, 1);
   assert.match(result.stderr, /no built pages/);
});
