#!/bin/sh
go tool leji validate || exit 1
go tool leji index --check || exit 1
