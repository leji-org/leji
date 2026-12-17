// Leji viewer boot script. Static (no per-layer interpolation): it reads the
// layer config from the #leji-docsify-config JSON block and configures Docsify.
// Kept as a vendored file (not inline) so the page can run under a strict
// Content-Security-Policy (script-src 'self'), which blocks any script injected
// through served Markdown content. Written alongside the page by `leji viewer`.
// Fallback mermaid node-text color for the layer's accent. The SDK computes this
// server-side and ships it in the config block (lejiMermaidTextColor), over every
// color form the manifest accepts; this covers only a viewer tree generated before
// that field existed, so it parses #rgb and #rrggbb and nothing else. WCAG relative
// luminance over linearized sRGB: whichever of #1a1a1a and #ffffff contrasts more
// with the accent, or #000000 when neither clears 4.5:1 (a mid-gray accent, where
// the extra half-stop of black is the best text color available). An unparseable
// value keeps the dark default.
function lejiMermaidTextColor(accent) {
   var hex = String(accent || '').replace(/^#/, '');
   if (hex.length === 3) {
      hex = hex.charAt(0) + hex.charAt(0) + hex.charAt(1) + hex.charAt(1) + hex.charAt(2) + hex.charAt(2);
   }
   if (!/^[0-9a-fA-F]{6}$/.test(hex)) return '#1a1a1a';
   var luminance = function (h) {
      var channel = function (i) {
         var c = parseInt(h.slice(i, i + 2), 16) / 255;
         return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
   };
   var ratio = function (a, b) {
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
   };
   var accentLuminance = luminance(hex);
   var onDark = ratio(luminance('1a1a1a'), accentLuminance);
   var onLight = ratio(luminance('ffffff'), accentLuminance);
   if (onDark < 4.5 && onLight < 4.5) return '#000000';
   return onDark >= onLight ? '#1a1a1a' : '#ffffff';
}

// Resolve a raw-HTML `<img src>` against the document that carries it, exactly as
// Docsify's relativePath routing already resolves the markdown image form. Returns
// the path under `contentBase` (query and fragment preserved) or null for a src that must be
// left as authored: empty, fragment- or query-only, root-relative, backslash-led,
// protocol-relative, any scheme reference, and any traversal escaping /content/.
// Traversal is rejected rather than clamped, because the server canonicalizes and a
// clamped path would quietly address the viewer chrome instead of the layer.
// Containment is judged on the decoded, normalized path, not the literal one,
// because the server canonicalizes percent-encoding and separators before it
// routes: an encoded `..` reads as traversal there even though URL keeps it.
// The value is first put through URL parsing's own input preprocessing (leading
// and trailing C0-control-and-space characters trimmed, then ASCII tab, LF, and
// CR removed anywhere in the value), so classification sees exactly what the
// parser sees; otherwise a padded or tab-split scheme reference slips past the
// first-character and scheme checks and gets rewritten.
function lejiResolveImgSrc(src, docDir, contentBase) {
   var origin = 'http://leji.invalid';
   var raw = String(src || '')
      .replace(/^[\x00-\x20]+/, '')
      .replace(/[\x00-\x20]+$/, '')
      .replace(/[\t\n\r]/g, '');
   if (raw === '') return null;
   var first = raw.charAt(0);
   if (first === '#' || first === '?' || first === '/' || first === '\\') return null;
   if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return null;
   var url;
   try {
      url = new URL(raw, origin + '/content/' + (docDir ? docDir + '/' : ''));
   } catch (e) {
      return null;
   }
   if (url.origin !== origin) return null;
   if (url.pathname.indexOf('/content/') !== 0) return null;
   var decoded;
   try {
      decoded = decodeURIComponent(url.pathname);
   } catch (e) {
      return null;
   }
   var parts = decoded.replace(/\\/g, '/').split('/');
   var kept = [];
   for (var i = 0; i < parts.length; i++) {
      if (parts[i] === '' || parts[i] === '.') continue;
      if (parts[i] === '..') kept.pop();
      else kept.push(parts[i]);
   }
   if (('/' + kept.join('/')).indexOf('/content/') !== 0) return null;
   // Re-based onto the content mount as this page addresses it: '/content/…' when
   // served locally, 'content/…' in an export, which the browser then resolves
   // against the page so a subpath-hosted tree still finds the file.
   return contentBase + url.pathname.slice('/content/'.length) + url.search + url.hash;
}

var lejiConfig = JSON.parse(document.getElementById('leji-docsify-config').textContent);
// Where this page addresses the layer's markdown, from the SDK's config block:
// '/content/' for the local server, 'content/' for an export. Everything the page
// fetches for itself is derived from it, so one generated value moves the whole
// chrome between the app root and a relative base. Older viewer trees carry no
// basePath in their config; they were server-flavored, so the app root is the
// correct fallback.
var lejiContentBase = typeof lejiConfig.basePath === 'string' ? lejiConfig.basePath : '/content/';

window.$docsify = Object.assign(lejiConfig, {
   // The viewer chrome lives at the web root; the layer's markdown is mounted under
   // the content base above. basePath points Docsify at the content mount; the alias
   // maps every nested `_sidebar.md` lookup to the single generated sidebar (so
   // nested routes do not 404), which basePath then resolves to <base>_sidebar.md.
   basePath: lejiContentBase,
   loadSidebar: '_sidebar.md',
   alias: { '/.*/_sidebar.md': '_sidebar.md' },
   // Markdown links resolve against the document that carries them, matching how
   // the same files read on disk and on any git host. Generated sidebar links are
   // emitted app-root absolute (leading slash) so they are unaffected. Without
   // this, a `../`-style link on a nested page escapes the router entirely.
   relativePath: true,
   // The generated not-found page, which ships live and exported. The route guard
   // below answers a route the layer has no page for with it before any request is
   // made; this setting covers a navigation whose route list could not be read, where
   // Docsify's one failing fetch then falls back to the same page.
   notFoundPage: '_404.md',
   subMaxLevel: 3,
   auto2top: true,
   // Docsify's script execution runs a `new Function(...)` over a rendered page's
   // <script> block when window.Vue is present. Nothing here needs it, and a
   // governed document is not a place to run code from, so it is off explicitly
   // rather than left to depend on Vue's absence.
   executeScript: false,
   // Collapse sibling groups; auto-expand the active trail (sidebar-collapse plugin).
   sidebarDisplayLevel: 1,
   search: {
      paths: 'auto',
      placeholder: 'Search the context layer…',
      noData: 'No matching documents.',
      depth: 6,
      namespace: 'leji-docs',
   },
   plugins: [
      function stripFrontmatter(hook) {
         // Context layer documents carry YAML frontmatter for tooling; readers shouldn't see it.
         hook.beforeEach(function (content) {
            return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
         });
      },
      function resolveImageSrc(hook, vm) {
         // relativePath resolves markdown images; a raw-HTML <img src="assets/x.svg">
         // passes through untouched and the browser resolves it against the page URL,
         // so on a nested page it 404s. Rewrite at render rather than on the way out:
         // a document's served bytes are the file's, verbatim. afterEach runs before
         // the compiled HTML is inserted, so the unresolved URL is never requested.
         hook.afterEach(function (html, next) {
            var rel = vm.route && vm.route.file ? vm.route.file : '';
            var cut = rel.lastIndexOf('/');
            var docDir = cut === -1 ? '' : rel.slice(0, cut);
            // Parsed in a detached container, never regexed over the HTML string.
            var container = document.createElement('div');
            container.innerHTML = html;
            container.querySelectorAll('img[src]').forEach(function (img) {
               var resolved = lejiResolveImgSrc(img.getAttribute('src'), docDir, lejiContentBase);
               if (resolved !== null) img.setAttribute('src', resolved);
            });
            next(container.innerHTML);
         });
      },
      function routeGuard(hook, vm) {
         // The browser knows the complete route set before it asks for a route: the
         // generated _routes.json, read fresh before each document fetch (the local
         // server regenerates it with the sidebar; an export carries it frozen with
         // its tree). A markdown route the set does not name is answered with the
         // generated _404.md instead of a request for a file that is not there.
         // Docsify has no pre-fetch hook and its router does not exist yet at init,
         // so the document fetch itself is wrapped here, and router.getFile is patched
         // on the wrapper's first run. The bracket is one call wide: the wrapped fetch's
         // first getFile call resolves its own document, and that call alone may be
         // substituted. Everything the same fetch goes on to do, which for a document
         // Docsify already holds includes rendering, loading the sidebar, and doneEach
         // with the search plugin's index fetches, sees the bracket closed, as does the
         // not-found fallback's own fetch. A list that cannot be fetched or parsed turns
         // the check off for that navigation.
         var routes = null;
         var resolving = false;
         var navigation = 0;
         var guarded = false;
         // The content base as the router resolves files under it, taken once from a
         // sentinel route: getBasePath() names the page itself when the viewer is opened
         // through an explicit index.html, while files still resolve under the content
         // directory. Null when an alias rewrites the sentinel, which leaves the check
         // off for the session.
         var base = null;
         var sentinel = 'leji-route-probe.md';
         function guard(router) {
            var getFile = router.getFile;
            var probe = getFile.call(router, '/leji-route-probe');
            if (typeof probe === 'string' && probe.slice(-sentinel.length) === sentinel) {
               base = probe.slice(0, probe.length - sentinel.length);
            }
            router.getFile = function (route, isRelative) {
               var file = getFile.apply(this, arguments);
               // The relative form is the router's parse, which names the route
               // itself: it stays the requested route whatever page renders for it.
               if (!resolving || isRelative || routes === null) return file;
               resolving = false;
               if (typeof file !== 'string' || file.indexOf(base) !== 0 || !/\.md$/.test(file)) return file;
               var key;
               try {
                  key = decodeURIComponent(file.slice(base.length));
               } catch (e) {
                  key = null; // no listed route decodes from a malformed escape
               }
               if (key !== null && routes.has(key)) return file;
               vm.lejiRouteMissing = true;
               return base + '_404.md';
            };
         }
         hook.init(function () {
            var original = vm._fetch;
            vm._fetch = function () {
               var self = this;
               var args = arguments;
               var current = ++navigation;
               if (!guarded) {
                  guard(self.router);
                  guarded = true;
               }
               fetch(lejiContentBase + '_routes.json', { cache: 'no-store' })
                  .then(function (r) {
                     return r.ok ? r.json() : null;
                  })
                  .then(function (list) {
                     return list && Array.isArray(list.routes) ? new Set(list.routes) : null;
                  })
                  .catch(function () {
                     return null;
                  })
                  .then(function (set) {
                     // A later navigation began while this list was read; that one renders.
                     if (current !== navigation) return;
                     routes = base === null ? null : set;
                     vm.lejiRouteMissing = false;
                     resolving = true;
                     try {
                        original.apply(self, args);
                     } finally {
                        // A route the fetch answers without a getFile call (an absolute
                        // one) leaves the bracket open; it closes here.
                        resolving = false;
                     }
                  });
            };
         });
      },
      function categoryBadge(hook, vm) {
         // Top-right classification chip: the category (emoji + label) every
         // governed page carries for agents, made visible to people. Records
         // append their date; ungoverned pages read "Reference"; the boot
         // profile and agent profiles get their own labels. Resolved against
         // the live-served index so it never disagrees with the tree.
         var cfg = window.$docsify;
         if (!cfg.lejiIndexRel || !cfg.lejiCategories) return;
         hook.doneEach(function () {
            // The not-found page classifies as nothing: no chip, and no index fetch.
            if (vm.lejiRouteMissing === true) {
               var stale = document.querySelector('.lj-cat');
               if (stale) stale.remove();
               return;
            }
            var rel = vm.route && vm.route.file ? vm.route.file : '';
            fetch(lejiContentBase + cfg.lejiIndexRel, { cache: 'no-store' })
               .then(function (r) {
                  return r.ok ? r.json() : null;
               })
               .then(function (idx) {
                  var label = null;
                  if (rel === cfg.lejiBootPath) {
                     label = '🤖 Boot profile';
                  } else if (cfg.lejiAgentsPrefix && rel.indexOf(cfg.lejiAgentsPrefix) === 0) {
                     label = cfg.lejiAgentsLabel;
                  } else if (idx && idx.entries) {
                     var prefix = null;
                     for (var i = 0; i < idx.entries.length; i++) {
                        var path = idx.entries[i].path;
                        if (path.length > rel.length && path.slice(-rel.length) === rel) {
                           prefix = path.slice(0, path.length - rel.length);
                           break;
                        }
                        if (path === rel) {
                           prefix = '';
                           break;
                        }
                     }
                     var entry = null;
                     for (var j = 0; j < idx.entries.length; j++) {
                        if (idx.entries[j].path === (prefix === null ? rel : prefix + rel)) {
                           entry = idx.entries[j];
                           break;
                        }
                     }
                     if (entry) {
                        label = cfg.lejiCategories[entry.category] || entry.category;
                        if (entry.kind === 'record') label += ' · ' + (entry.date || 'record');
                     } else {
                        label = 'Reference';
                     }
                  }
                  var el = document.querySelector('.lj-cat');
                  if (!label) {
                     if (el) el.remove();
                     return;
                  }
                  if (!el) {
                     el = document.createElement('div');
                     el.className = 'lj-cat';
                     document.body.appendChild(el);
                  }
                  el.textContent = label;
               })
               .catch(function () {
                  /* badge is best-effort chrome */
               });
         });
      },
      function sidebarLoadingState(hook) {
         // The sidebar is generated server-side per request, so on a fresh load the
         // nav element sits empty until _sidebar.md arrives (longer on large layers).
         // Show a placeholder immediately; Docsify overwrites the nav's content when
         // the compiled sidebar lands, which removes it without any cleanup hook.
         hook.mounted(function () {
            var nav = document.querySelector('.sidebar-nav');
            if (!nav || nav.children.length > 0 || nav.textContent.trim() !== '') return;
            var p = document.createElement('p');
            p.className = 'lj-nav-loading';
            p.textContent = 'Loading navigation…';
            nav.appendChild(p);
         });
      },
      function poweredByLeji(hook) {
         // A small fixed mark in the lower-right corner of the content area,
         // out of the sidebar's way. viewer.poweredBy: false removes it.
         hook.mounted(function () {
            if (window.$docsify.lejiPoweredBy === false) return;
            if (document.querySelector('.leji-powered')) return;
            var f = document.createElement('div');
            f.className = 'leji-powered';
            f.innerHTML =
               'Powered by <a href="https://leji.org" target="_blank" rel="noopener noreferrer">' +
               '<span class="spark" aria-hidden="true">✦</span> <strong>Leji</strong></a>';
            document.body.appendChild(f);
         });
      },
      function brandMermaid(hook) {
         // Theme mermaid diagrams for the color scheme the page renders in, which
         // is the layer's where it names one and the operating system's otherwise;
         // runs at init so it lands after mermaid.min.js (loaded last) is present.
         // In the light scheme the nodes take the layer's accent color, and the
         // node-text color is the SDK's, computed at generation time over every
         // color form the manifest accepts; the local fallback covers only a viewer
         // tree generated before that field shipped. In the dark scheme the grounds
         // are fixed, because an authored accent that reads on white need not read
         // on the dark ground. Lines take the link tone the generator derives from
         // the context layer's primary (lejiTones, absent for a context layer that sets none), and
         // edge labels, whose text is the node text color, sit on a ground of their
         // own in both schemes rather than on mermaid's default.

         // The scheme the layer named, stamped on the root element at generation
         // time, or nothing at all where the choice is the reader's system's. A
         // stamped page cannot change scheme while it is open, so it resolves its
         // palette once and registers no change listener; only light and dark are
         // read as a choice, which is the same rule the generator applies.
         var stamped = document.documentElement.dataset.appearance;
         var forced = stamped === 'light' || stamped === 'dark' ? stamped : null;
         var darkScheme =
            forced === null && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
         function themeVariables() {
            var tones = window.$docsify.lejiTones;
            if (forced === 'dark' || (darkScheme && darkScheme.matches)) {
               return {
                  primaryColor: '#1b2422',
                  primaryTextColor: '#f2f4f3',
                  primaryBorderColor: tones ? tones.dark.link : '#70d8c2',
                  lineColor: tones ? tones.dark.link : '#70d8c2',
                  secondaryColor: '#161e1d',
                  tertiaryColor: '#131a19',
                  background: '#131a19',
                  edgeLabelBackground: '#131a19',
                  darkMode: true,
               };
            }
            var textColor =
               window.$docsify.lejiMermaidTextColor || lejiMermaidTextColor(window.$docsify.themeColor);
            return {
               primaryColor: window.$docsify.themeColor,
               primaryTextColor: textColor,
               lineColor: tones ? tones.light.link : '#666',
               tertiaryColor: '#f7f8f5',
               // Edge-label text is the node text color, so its ground is one that
               // color reads on: the primary where the text is white, the code ground
               // otherwise.
               edgeLabelBackground:
                  textColor === '#ffffff' ? window.$docsify.themeColor : tones ? tones.light.codeBg : '#e8f4ee',
            };
         }
         // Mermaid bakes its colors into the SVG it writes, so CSS cannot re-theme a
         // rendered diagram and a plain re-run skips every node carrying
         // data-processed. Keeping the authored source on the element is what makes
         // a scheme change re-renderable without a reload. This handler runs before
         // the mermaid plugin's own doneEach, which is what renders them: docsify
         // calls a hook's handlers in registration order, and this plugin is
         // registered before the vendored plugin appends its own.
         hook.doneEach(function () {
            var pending = document.querySelectorAll('.mermaid:not([data-processed])');
            for (var i = 0; i < pending.length; i++) {
               pending[i].setAttribute('data-leji-source', pending[i].textContent);
            }
         });
         hook.init(function () {
            if (!window.mermaid || !window.$docsify.themeColor) return;
            window.mermaid.initialize({ startOnLoad: false, theme: 'base', themeVariables: themeVariables() });
            if (!darkScheme) return;
            var rerender = function () {
               window.mermaid.initialize({ startOnLoad: false, theme: 'base', themeVariables: themeVariables() });
               var rendered = document.querySelectorAll('.mermaid[data-processed]');
               for (var i = 0; i < rendered.length; i++) {
                  var source = rendered[i].getAttribute('data-leji-source');
                  if (source === null) continue;
                  rendered[i].textContent = source;
                  rendered[i].removeAttribute('data-processed');
               }
               window.mermaid.run({ querySelector: '.mermaid' });
            };
            // MediaQueryList became an EventTarget after prefers-color-scheme
            // shipped, so the older listener form is the only one some browsers have.
            if (darkScheme.addEventListener) darkScheme.addEventListener('change', rerender);
            else if (darkScheme.addListener) darkScheme.addListener(rerender);
         });
      },
   ],
});
