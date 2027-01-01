#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
app="${1:-build/Motif.app}"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources/UI"
cp Info.plist "$contents/"
cp -RX Assets/. "$contents/Resources/"
# A local model built with ActionModel.py takes precedence. Otherwise
# cache the published model for future builds. The app runs offline.
if [[ ! -d Assets/Actions.mlmodelc ]]; then
    mkdir -p build
    archive=build/Motif-Actions.zip
    digest=e8c9f91ea2f83813d46cf7c2778bc60c9af40d0b36efb34f0ab766f97473c483
    verify_action_model() {
        printf '%s  %s\n' "$digest" "$1" | shasum -a 256 --check --status
    }
    if [[ ! -f "$archive" ]] || ! verify_action_model "$archive"; then
        if [[ ! -f "$archive.part" ]] || ! verify_action_model "$archive.part"; then
            echo 'Downloading the Motif action model (178 MB)…'
            curl --fail --location --connect-timeout 20 --retry 4 --continue-at - --output "$archive.part" \
                https://github.com/Ry3nG/motif/releases/download/v2.0.0/Motif-Actions.zip
        fi
        if ! verify_action_model "$archive.part"; then
            mv "$archive.part" "$archive.invalid.$$"
            echo 'Action model checksum mismatch. Run the build again.' >&2
            exit 1
        fi
        mv "$archive.part" "$archive"
    fi
    unzip -oq "$archive" 'Actions.mlmodelc/*' -d "$contents/Resources"
fi
unzip -oq Takes.zip 'Motif Takes/*.mp4' -d "$contents/Resources"
cp UI/* "$contents/Resources/UI/"
version=$(plutil -extract CFBundleShortVersionString raw "$contents/Info.plist")
sed "s/@version@/$version/g" UI/index.html > "$contents/Resources/UI/index.html"
awk '
  /@phase-style/ { while ((getline line < "../Web/phase.css") > 0) print line; next }
  /@phase-player/ { while ((getline line < "../Web/phase.js") > 0) print line; next }
  { print }
' Review/index.html > "$contents/Resources/Review.html"
cp ../Web/{review.js,phase.js,phase.css} "$contents/Resources/UI/"
files=(Sources/*.swift)
temp=$(mktemp -d)
cleanup_objects() {
    for object in "$temp"/*.o; do
        if [[ -f "$object" ]]; then unlink "$object"; fi
    done
    rmdir "$temp"
}
trap cleanup_objects EXIT
for file in Sources/*.c; do
    clang -std=c11 -O3 -Wno-deprecated-declarations -target arm64-apple-macosx15.0 -c "$file" -o "$temp/$(basename "$file").o"
done
swiftc -import-objc-header Sources/Motion.h "$temp"/*.o -swift-version 5 -suppress-warnings -O -whole-module-optimization -target arm64-apple-macosx15.0 "${files[@]}" -o "$contents/MacOS/Motif"
xattr -d com.apple.FinderInfo "$app" 2>/dev/null || true
codesign --force --sign - --timestamp=none "$app"
codesign --verify --deep "$app"
