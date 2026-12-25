#!/bin/sh
pipenv run leji validate || exit 1
pipenv run leji index --check || exit 1
