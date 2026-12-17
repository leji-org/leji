import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { inlineGapFindings } from '../src/inline-gap.ts';

// The build compresses its markup, so a line break between text and inline code renders
// as nothing and the reader sees "Usestatus". The site build runs this reading over every
// built page; these are the three ways a page fails it and the forms that must pass.

const read = (html: string) => inlineGapFindings(html, { route: '/fixture/' }).map((finding) => finding.what);

test('a word running into inline code is found', () => {
   assert.deepEqual(read('<p>Run the word<code>x</code> here.</p>'), ['a word running into inline code']);
});

test('inline code running into a word is found', () => {
   assert.deepEqual(read('<p>Run <code>x</code>word here.</p>'), ['inline code running into a word']);
});

test('punctuation running into inline code is found', () => {
   assert.deepEqual(read('<p>That is the end.<code>x</code> Next.</p>'), ['punctuation running into inline code']);
});

test('a finding names its route and the text around it', () => {
   assert.deepEqual(inlineGapFindings('<p>Use<code>x</code> now.</p>', { route: '/es/quickstart/' }), [
      {
         route: '/es/quickstart/',
         what: 'a word running into inline code',
         context: '<p>Use<code>x</code> now.</p>',
      },
   ]);
});

test('inline code with a space either side passes', () => {
   assert.deepEqual(read('<p>Run the word <code>x</code> here, then end. <code>y</code> follows.</p>'), []);
});

test('code inside a preformatted block passes', () => {
   assert.deepEqual(read('<p>See below.</p><pre>the word<code>x</code>word end.<code>y</code></pre>'), []);
});

test('code inside an element placed by layout passes', () => {
   assert.deepEqual(read('<p>See below.</p><div class="flows">plan<code>x</code>build</div>'), []);
});

test('a class name that only contains a layout class, or another attribute naming one, is not placed by layout', () => {
   assert.deepEqual(read('<p class="rectangular">Use<code>x</code> now.</p>'), ['a word running into inline code']);
   assert.deepEqual(read('<p data-class="flows">Use<code>x</code> now.</p>'), ['a word running into inline code']);
});

test('an element carrying a layout class among other classes is placed by layout', () => {
   assert.deepEqual(read('<p>See below.</p><div class="x flows y">plan<code>x</code>build</div>'), []);
});

test('a class written inside another attribute value is not the element class', () => {
   assert.deepEqual(read(`<p title=' class="flows"'>Use<code>x</code> now.</p>`), ['a word running into inline code']);
});

test('tag and attribute names match in any case, as HTML reads them', () => {
   assert.deepEqual(read('<p CLASS="flows">Use<code>x</code> now.</p>'), []);
   assert.deepEqual(read('<DIV class="flows">Use<code>x</code> now.</div>'), []);
});

test('inline code written in capitals is read as inline code', () => {
   assert.deepEqual(read('<p>Run the word<CODE>x</CODE>here.</p>'), [
      'a word running into inline code',
      'inline code running into a word',
   ]);
});
