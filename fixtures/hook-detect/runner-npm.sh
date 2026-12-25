#!/bin/sh
npx --no-install @leji-org/leji validate || exit 1
npx --no-install @leji-org/leji index --check || exit 1
