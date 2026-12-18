// Reads a tag's attributes the way HTML does, and removes the elements a built-page check
// does not read, chosen by class. An element is removed when its `class` attribute carries
// one of the names as a whole class: a class that only contains a name, another attribute
// such as `data-class`, or `class="..."` written inside another attribute's value keeps its
// text read. Tag and attribute names match in any case. The removal ends at the first
// close tag of the element's name, so an element nested in one of the same name leaves the
// rest of the outer element read, never more of the page removed.

/** HTML's whitespace, which separates attributes, and the classes in a `class` value. */
const SPACE = /[\t\n\f\r ]/;
/** An opening tag: its name, then attributes whose quoted values may hold `>`. */
const OPENING = /<([A-Za-z][^\t\n\f\r />]*)(?:[^>"']|"[^"]*"|'[^']*')*>/g;

/** A tag's attributes in order, by lowercased name, each with its value (empty when the
 *  attribute has none). A value is double-quoted, single-quoted or unquoted, and its text
 *  is never read as a name. A repeated name keeps its first value, as HTML does. */
export function attributes(tag: string): Map<string, string> {
   const found = new Map<string, string>();
   const end = tag.endsWith('>') ? tag.length - 1 : tag.length;
   let i = /^<\/?[^\t\n\f\r />]*/.exec(tag)?.[0].length ?? 0;
   while (i < end) {
      if (SPACE.test(tag[i]) || tag[i] === '/') {
         i++;
         continue;
      }
      // A name runs to whitespace, `/`, `>` or `=`; HTML lets it begin with `=`.
      let j = i + 1;
      while (j < end && !SPACE.test(tag[j]) && !'/>='.includes(tag[j])) j++;
      const name = tag.slice(i, j).toLowerCase();
      let k = j;
      while (k < end && SPACE.test(tag[k])) k++;
      let value = '';
      if (tag[k] === '=') {
         k++;
         while (k < end && SPACE.test(tag[k])) k++;
         const quote = tag[k];
         if (quote === '"' || quote === "'") {
            const close = tag.indexOf(quote, k + 1);
            const stop = close < 0 || close > end ? end : close;
            value = tag.slice(k + 1, stop);
            j = stop + 1;
         } else {
            let v = k;
            while (v < end && !SPACE.test(tag[v])) v++;
            value = tag.slice(k, v);
            j = v;
         }
      }
      if (!found.has(name)) found.set(name, value);
      i = j;
   }
   return found;
}

/** `markup` with every element carrying one of `classes` replaced by `replacement`. */
export function withoutClasses(markup: string, classes: readonly string[], replacement: string): string {
   const wanted = new Set(classes);
   const opening = new RegExp(OPENING.source, 'g');
   let kept = '';
   let from = 0;
   for (let open = opening.exec(markup); open; open = opening.exec(markup)) {
      const value = attributes(open[0]).get('class');
      if (value === undefined || !value.split(SPACE).some((name) => wanted.has(name))) continue;
      const name = open[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const closing = new RegExp(`</${name}[\\t\\n\\f\\r ]*>`, 'gi');
      closing.lastIndex = opening.lastIndex;
      const close = closing.exec(markup);
      if (!close) continue;
      kept += markup.slice(from, open.index) + replacement;
      from = opening.lastIndex = closing.lastIndex;
   }
   return kept + markup.slice(from);
}
