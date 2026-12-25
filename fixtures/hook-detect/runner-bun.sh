#!/bin/sh
bun run leji validate || exit 1
bun run leji index --check || exit 1
