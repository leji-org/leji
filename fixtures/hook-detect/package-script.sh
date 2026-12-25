#!/bin/sh
npm run leji -- validate || exit 1
npm run leji -- index --check || exit 1
