# fixture

This is the **Leji context layer** for `fixture`: the shared, validated context
people and coding agents read before working in this repository. Start with the boot
profile, then browse the categories in the sidebar.

This page is yours to edit. The map below is rendered between the markers by the viewer
and by `leji export`; this file is never rewritten.

<!-- leji:generated-map:start -->
```mermaid
flowchart LR
  boot["🤖 Boot profile"]
  cat_domain["Domain context · 4 docs"]
  boot --> cat_domain
  cat_system["Shared context · 3 docs"]
  boot --> cat_system
  cat_practice["Business · 3 docs"]
  boot --> cat_practice
  cat_governance["Shared context · 1 doc"]
  boot --> cat_governance
  cat_decisions["Decisions context · 1 doc"]
  boot --> cat_decisions
```
<!-- leji:generated-map:end -->

- Write a ```mermaid code block in any document and it renders as a diagram here.
- Run `leji conformance` to see the level this layer claims and verifies.
