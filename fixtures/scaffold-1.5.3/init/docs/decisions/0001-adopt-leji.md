---
id: adopt-leji
title: Adopt the Leji context layer
status: accepted
date: 2026-12-22
deciders:
  - Acme Platform Team
---

# Adopt the Leji context layer

## Context

This repository takes a shared, versioned context layer: one record of how it works, kept in the repository and read by people and agents alike.

## Decision

Adopt Leji at the `core` level: manifest, boot profile, category content, decision records.

## Consequences

Context changes ride the same review gate as the work that surfaces them, and Acme Platform Team owns the layer. Agent entrypoints point at the context layer rather than carrying their own copy: the portable `AGENTS.md` pointer where the scaffold writes one, and vendor entrypoints only where `leji adopt --wire-adapters` converts them with your consent.
