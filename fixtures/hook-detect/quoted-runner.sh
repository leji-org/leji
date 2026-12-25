#!/bin/sh
'pnpm' 'exec' 'leji' validate || exit 1
'pnpm' 'exec' 'leji' index --check || exit 1
