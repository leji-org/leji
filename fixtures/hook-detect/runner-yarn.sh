#!/bin/sh
yarn leji validate || exit 1
yarn leji index --check || exit 1
