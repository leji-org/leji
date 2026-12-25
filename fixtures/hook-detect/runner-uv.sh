#!/bin/sh
uv run leji validate || exit 1
uv run leji index --check || exit 1
