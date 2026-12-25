#!/bin/sh
leji validate || printf '%s\n' \
   leji index --check
