#!/bin/sh
leji --root . validate || exit 1
leji index --check || exit 1
