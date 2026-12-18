import {
   isAlias,
   isMap,
   isPair,
   isScalar,
   isSeq,
   parseDocument,
   Schema,
   type CollectionTag,
   type ScalarTag,
   type Tags,
} from 'yaml';

export interface Frontmatter {
   /** Parsed YAML frontmatter object, or null when the document has none. */
   data: Record<string, unknown> | null;
   /** Document body after the frontmatter block (the whole file when none). */
   body: string;
   /** Parse error message when the frontmatter block exists but is invalid YAML. */
   error?: string;
}

/** The two tags a plain number resolves to in the YAML 1.2 core schema. */
const NUMBER_TAGS: ReadonlySet<string> = new Set(['tag:yaml.org,2002:int', 'tag:yaml.org,2002:float']);

/**
 * The core schema's number tags, each giving back the scalar's own text when its
 * value is not a finite number: `.inf`, `.nan`, and a number too large for a double.
 * Frontmatter is validated and printed as JSON, which has no such value, and the
 * three SDKs would each spell one differently wherever a finding quotes it. The
 * Python and Go readers keep the same words as text, so one plain word is one value
 * in all three. A tag the author wrote, `!!float .inf`, reads the same way.
 */
function finiteNumberTags(tags: Tags): Tags {
   return tags.map((tag) => {
      if (typeof tag === 'string' || !NUMBER_TAGS.has(tag.tag) || !('resolve' in tag)) return tag;
      const numberTag = tag as ScalarTag;
      const resolve: ScalarTag['resolve'] = (text, onError, options) => {
         const resolved = numberTag.resolve(text, onError, options);
         const value = isScalar(resolved) ? resolved.value : resolved;
         return typeof value === 'number' && !Number.isFinite(value) ? text : resolved;
      };
      return { ...numberTag, resolve };
   });
}

/**
 * The `!!pairs` and `!!omap` tags, except that an entry that is a one-pair mapping with
 * an anchor stays that mapping in the document. The library makes each entry its pair
 * and drops the mapping, and the mapping's anchor with it, so an alias to that entry
 * would name no node and the walk below would not see a cycle through it. The Python
 * and Go readers keep the mapping, so the three read such an alias, and refuse such a
 * cycle, alike. The sequence's value is still built from the pairs the library made,
 * so its checks and its value are the same as with no anchor.
 */
const PAIR_TAGS: Tags = new Schema({ customTags: ['pairs', 'omap'] }).tags.flatMap((tag) => {
   if (tag.tag !== 'tag:yaml.org,2002:pairs' && tag.tag !== 'tag:yaml.org,2002:omap') return [];
   const pairsTag = tag as CollectionTag;
   const resolve: CollectionTag['resolve'] = (seq, onError, options) => {
      const entries = isSeq(seq) ? [...seq.items] : [];
      const resolved = pairsTag.resolve?.(seq, onError, options);
      if (!isSeq(resolved)) return resolved;
      const built = Object.assign(Object.create(resolved) as typeof resolved, { items: [...resolved.items] });
      let kept = false;
      entries.forEach((entry, i) => {
         if (isMap(entry) && entry.anchor && entry.items.length === 1) {
            resolved.items[i] = entry;
            kept = true;
         }
      });
      if (kept) {
         const toJSON = resolved.toJSON;
         resolved.toJSON = (...args) => toJSON.apply(built, args);
      }
      return resolved;
   };
   return [{ ...pairsTag, resolve }];
});

/**
 * The explicit `!!timestamp` and `!!binary` tags, each giving the scalar's own text.
 * The library builds a date for the first and bytes for the second. JSON holds
 * neither: a schema's string field would refuse that value, and a mapping key would
 * print as the date in the machine's time zone or as the decoded bytes. The Python and
 * Go readers keep the text, so the tagged scalar is one value and one key in each SDK.
 * A word that is not a date is its text too, where the library would refuse the block,
 * and so is a word such as 1234 or true, which no SDK types under these tags.
 */
const TEXT_TAGS: ScalarTag[] = ['tag:yaml.org,2002:timestamp', 'tag:yaml.org,2002:binary'].map((tag) => ({
   tag,
   resolve: (text: string) => text,
}));

/**
 * The explicit `!!set` tag, read as the mapping the author wrote. The library builds
 * a set, which prints as an empty object wherever a finding quotes it, and refuses a
 * set whose values are not all null. The Python and Go readers keep the mapping. A
 * tag with no `resolve` and no node class leaves the mapping as the library composed
 * it, so the walk below reads the same nodes as in a mapping written without the tag.
 */
const SET_TAG: CollectionTag = { tag: 'tag:yaml.org,2002:set', collection: 'map' };

/**
 * The characters YAML allows nowhere in a document: the C0 controls other than tab,
 * line feed and carriage return, DEL, the C1 controls other than U+0085, and the two
 * noncharacters. The `yaml` package reads them as text where PyYAML and yaml.v3
 * refuse the document, so the three readers refuse them here, in the same words.
 */
const NOT_YAML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u0084\u0086-\u009F\ufffe\uffff]/;

/** The frontmatter error for the first such character in the block, or undefined. */
function disallowedCharacter(raw: string): string | undefined {
   const found = NOT_YAML.exec(raw);
   if (!found) return undefined;
   const code = found[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
   return `invalid YAML: the frontmatter holds U+${code}, a character YAML does not allow`;
}

/**
 * The most values the aliases of one block may bring in, each alias counted as every
 * value of the node it names. Far above any hand-written block, and far below what
 * would exhaust a reader that copies what an alias names, as the Go reader does.
 */
const MAX_ALIASED_VALUES = 1_000_000;

/**
 * The most levels a block may nest: the sequences and mappings on one path down from
 * the block's own mapping, which is the first, each alias counted as the levels of
 * the node it names. Far above any hand-written block, and far below the depth at
 * which a reader or a command that walks the value recursively runs out of stack.
 */
const MAX_DEPTH = 100;

/** The depth refusal, in the same words wherever the depth is met. */
const TOO_DEEP = `the frontmatter nests more than ${MAX_DEPTH} levels`;

/**
 * A scalar key as the result holds it: null is the empty string, a boolean or a
 * number is its JavaScript spelling, and a string is itself. Two keys of one mapping
 * with the same string are one key twice. The Python and Go readers spell keys the
 * same way, so they refuse the same pairs.
 */
function keyString(value: unknown): string {
   return value === null || value === undefined ? '' : String(value);
}

interface Frame {
   node: unknown;
   children: unknown[];
   at: number;
   total: number;
   keys: Set<string>;
   deepest: number;
}

/**
 * The first reason the composed block cannot be read as a value, or undefined. The
 * walk is in document order, each mapping's pairs in turn, key then value; the
 * Python and Go readers walk their documents the same way, so the three refuse one
 * block in the same words. It refuses a sequence or a mapping used as a key, a key
 * its mapping already holds, an alias to a node that contains it (the value would
 * contain itself), a block that nests more than MAX_DEPTH levels, and aliases that
 * bring in more than MAX_ALIASED_VALUES values. The walk keeps its own stack, so a
 * deep block costs no call depth here.
 */
function structureError(root: unknown): string | undefined {
   // The node each anchor names at this point of the walk: the last one before it.
   const anchors = new Map<string, unknown>();
   // A finished collection's values, counting each alias as the node it names.
   const sizes = new Map<unknown, number>();
   // A finished collection's levels, counting each alias as the node it names.
   const depths = new Map<unknown, number>();
   const open = new Set<unknown>();
   const stack: Frame[] = [];
   let aliased = 0;
   let next: unknown = root;
   let pending = true;
   for (;;) {
      if (pending) {
         pending = false;
         const node = next;
         let size = 1;
         if (isAlias(node)) {
            const named = anchors.get(node.source);
            if (named !== undefined) {
               if (open.has(named)) return 'an alias refers to a node that contains it';
               const levels = depths.get(named) ?? 0;
               if (stack.length + levels > MAX_DEPTH) return TOO_DEEP;
               const parent = stack.at(-1);
               if (parent) parent.deepest = Math.max(parent.deepest, levels);
               size = sizes.get(named) ?? 1;
               aliased += size;
               if (aliased > MAX_ALIASED_VALUES) return `the aliases bring in more than ${MAX_ALIASED_VALUES} values`;
            }
         } else {
            const anchor = (node as { anchor?: string } | null)?.anchor;
            if (anchor) anchors.set(anchor, node);
            // A pair standing as a sequence's entry, which `!!pairs` and `!!omap` make
            // of each one-pair mapping, is that mapping: one level, its key and value.
            if (isMap(node) || isSeq(node) || isPair(node)) {
               const children = isSeq(node)
                  ? [...node.items]
                  : (isMap(node) ? node.items : [node]).flatMap((pair) => [pair.key, pair.value]);
               if (stack.length + 1 > MAX_DEPTH) return TOO_DEEP;
               open.add(node);
               stack.push({ node, children, at: 0, total: 1, keys: new Set(), deepest: 0 });
               continue;
            }
         }
         if (stack.length === 0) return undefined;
         stack[stack.length - 1].total += size;
      }
      const top = stack[stack.length - 1];
      if (top.at === top.children.length) {
         stack.pop();
         open.delete(top.node);
         sizes.set(top.node, top.total);
         depths.set(top.node, 1 + top.deepest);
         if (stack.length === 0) return undefined;
         const parent = stack[stack.length - 1];
         parent.total += top.total;
         parent.deepest = Math.max(parent.deepest, 1 + top.deepest);
         continue;
      }
      const child = top.children[top.at];
      if (!isSeq(top.node) && top.at % 2 === 0) {
         const key = isAlias(child) ? anchors.get(child.source) : child;
         if (isMap(key) || isSeq(key)) return 'a sequence or a mapping is used as a mapping key';
         if (key !== undefined || !isAlias(child)) {
            const spelled = keyString(isScalar(key) ? key.value : null);
            if (top.keys.has(spelled)) return `duplicate key: ${spelled}`;
            top.keys.add(spelled);
         }
      }
      top.at++;
      next = child;
      pending = true;
   }
}

/** Whether a read reports the library's warnings on the process; off inside {@link withoutYamlWarnings}. */
let reportWarnings = true;

/**
 * Run `fn` with the reader's YAML warnings kept off the process, and turn them back on
 * however `fn` ends. A warning is advice about a block, never a reason to
 * refuse it, so a command that reads frontmatter only to look a value up, and reports
 * nothing about the files it read, keeps its output its own this way. Every block reads
 * to the same data, body and error inside and outside.
 */
export function withoutYamlWarnings<T>(fn: () => T): T {
   const previous = reportWarnings;
   reportWarnings = false;
   try {
      return fn();
   } finally {
      reportWarnings = previous;
   }
}

/**
 * Extract the leading YAML frontmatter block (`---` fences) from markdown.
 * A plain scalar is typed by the YAML 1.2 core schema: null, the six true and false
 * spellings, decimal, `0o` and `0x` integers and decimal floats. Everything else is
 * a string: dates, yes and no, and a number with no finite value.
 */
export function parseFrontmatter(text: string): Frontmatter {
   if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) {
      return { data: null, body: text };
   }
   const fence = /(\r?\n)---[ \t]*\r?\n/.exec(text.slice(3));
   if (!fence) {
      return { data: null, body: text, error: 'unterminated frontmatter block' };
   }
   // Capture group 1 is the line terminator that ends the block's last line, so
   // the slice keeps it whole: taking a fixed single character leaves a CRLF
   // file's bare `\r` behind, which YAML folds into the last scalar's value.
   const raw = text.slice(3, 3 + fence.index + fence[1].length);
   const body = text.slice(3 + fence.index + fence[0].length);
   const disallowed = disallowedCharacter(raw);
   if (disallowed !== undefined) return { data: null, body, error: disallowed };
   try {
      // `parse` with the document step made visible: the library's own duplicate-key
      // test compares typed values, and its alias limit counts differently from the
      // other two readers, so the walk below takes both over before any value is built.
      // `logLevel: 'error'` silences the warning the library itself emits while building a
      // value (a key that is an object), and nothing else: it still records every error.
      const doc = parseDocument(raw, {
         // The text and set tags come first, so they are the ones used under any schema: the library
         // takes the first tag of a name, and a `%YAML 1.1` directive gives the block a schema with
         // its own `!!binary` and `!!set` tags, which build bytes and a set.
         customTags: (tags) => [...TEXT_TAGS, SET_TAG, ...finiteNumberTags(tags), ...PAIR_TAGS],
         uniqueKeys: false,
         logLevel: reportWarnings ? 'warn' : 'error',
      });
      if (reportWarnings) for (const warning of doc.warnings) process.emitWarning(warning);
      // The library composes a block by recursion. Where it runs out of call stack it
      // reports the collection, or the scalar whose tag it was resolving, under one of
      // these two codes, and leaves the block composed down to that node. How deep
      // that is moves with the runtime and with how long the process has run, and the
      // words are the engine's own. When the nesting is what ran the stack out, that
      // node is far more than MAX_DEPTH levels down, and the walk refuses a block at
      // that level before it reads further, so under either code the depth refusal
      // takes the library error's place. Any other answer of the walk leaves the
      // library's error standing: the tag code also stands for a tag the library
      // cannot resolve, and the walk's other refusals name a second fault.
      const first = doc.errors[0];
      const ranOut = first?.code === 'RESOURCE_EXHAUSTION' || first?.code === 'TAG_RESOLVE_FAILED';
      if (first !== undefined && !ranOut) throw first;
      const refused = structureError(doc.contents);
      if (refused !== undefined && (first === undefined || refused === TOO_DEEP)) {
         return { data: null, body, error: `invalid YAML: ${refused.split('\n')[0]}` };
      }
      if (first !== undefined) throw first;
      const data: unknown = doc.toJS({ maxAliasCount: -1 });
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
         return { data: null, body, error: 'frontmatter is not a YAML mapping' };
      }
      return { data: data as Record<string, unknown>, body };
   } catch (e) {
      return { data: null, body, error: `invalid YAML: ${(e as Error).message.split('\n')[0]}` };
   }
}
