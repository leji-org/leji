#!/bin/sh
leji validate || exit 1
leji index --check || { echo stale; exit 1; }
npm test
