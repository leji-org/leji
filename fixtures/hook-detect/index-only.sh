#!/bin/sh
leji index --check || exit 1
npm test
