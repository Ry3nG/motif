#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
app="${1:-build/Motif.app}"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources/UI"
cp Info.plist "$contents/"
cp -RX Assets/. "$contents/Resources/"
cp UI/* "$contents/Resources/UI/"
cp Review/index.html "$contents/Resources/Review.html"
cp ../Web/review.js "$contents/Resources/UI/review.js"
files=(Sources/*.swift)
temp=$(mktemp -d)
trap 'rm -f "$temp/Motion.o"; rmdir "$temp"' EXIT
clang -std=c11 -O3 -Wno-deprecated-declarations -target arm64-apple-macosx15.0 -c Sources/Motion.c -o "$temp/Motion.o"
swiftc -import-objc-header Sources/Motion.h "$temp/Motion.o" -swift-version 5 -suppress-warnings -O -whole-module-optimization -target arm64-apple-macosx15.0 "${files[@]}" -o "$contents/MacOS/Motif"
xattr -d com.apple.FinderInfo "$app" 2>/dev/null || true
codesign --force --sign - --timestamp=none "$app"
codesign --verify --deep "$app"
