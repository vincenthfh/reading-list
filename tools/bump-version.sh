#!/bin/bash
# Run before each push: stamps every local file reference (?v=...) with a new
# version, so browsers load the new code instead of an old saved copy.
cd "$(dirname "$0")/.."
v=$(date +%Y%m%d%H%M%S)
perl -pi -e "s/\\?v=\\d+/?v=$v/g" index.html js/*.js
echo "version $v"
