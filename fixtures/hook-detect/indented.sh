#!/bin/sh
if [ -f leji.json ]; then
   leji validate || exit 1
	leji index --check || exit 1
fi
