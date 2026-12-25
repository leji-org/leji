#!/bin/sh
pdm run leji validate || exit 1
pdm run leji index --check || exit 1
