#!/bin/sh
leji validate || exit 1
leji index \
   --check || exit 1
