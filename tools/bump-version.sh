#!/bin/sh
# Bump the cache-busting ?v=N on every CSS/JS reference so browsers (and
# GitHub Pages' 10-minute cache) never mix old and new modules.
set -e
cd "$(dirname "$0")/.."
cur=$(grep -o 'app.css?v=[0-9]*' index.html | grep -o '[0-9]*$')
next=$((cur + 1))
sed -i.bak -E "s/\?v=[0-9]+/?v=$next/g" index.html && rm index.html.bak
for f in js/*.js; do
  sed -i.bak -E "s#from '(\./[a-z]+\.js)(\?v=[0-9]+)?'#from '\1?v=$next'#g" "$f" && rm "$f.bak"
done
echo "version $next"
