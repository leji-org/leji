#!/bin/sh
poetry run leji validate || exit 1
poetry run leji index --check || exit 1
