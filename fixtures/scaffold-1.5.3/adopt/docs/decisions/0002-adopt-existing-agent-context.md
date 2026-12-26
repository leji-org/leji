---
id: adopt-existing-agent-context
title: Adopt existing agent instructions into the context layer
status: accepted
date: 2026-12-22
deciders:
  - Acme Platform Team
---

# Adopt existing agent instructions into the context layer

## Context

This repository already carried agent configuration (AGENTS.md). That content is team knowledge that belonged in the context layer, not in a per-tool file.

## Decision

Its content was migrated into the layer (see `docs/governance/`). The original file(s) were left unchanged; converting them to one-line redirects is a separate, consented step (`leji adopt --wire-adapters`).

## Consequences

The context layer is the single source of truth. Until the vendor entrypoints redirect, the layer does not claim core conformance.
