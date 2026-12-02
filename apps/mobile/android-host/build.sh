#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
hostdir="$root/apps/mobile/android-host"
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-"$HOME/Android/Sdk"}}
bt="$sdk/build-tools/${ANDROID_BUILD_TOOLS:-36.0.0}"
platform="$sdk/platforms/android-36/android.jar"
aar="${NSH_ANDROID_AAR:-$HOME/.nsh/embed/android/nsh.aar}"

jdk=""
for candidate in "${JAVA_HOME:-}" /usr/lib/jvm/java-17-openjdk-amd64 /usr/lib/jvm/java-21-openjdk-amd64; do
  if [[ -n "$candidate" && -x "$candidate/bin/javac" ]]; then
    ver=$("$candidate/bin/javac" -version 2>&1 | sed -n 's/^javac \([0-9][0-9]*\).*/\1/p' || true)
    if [[ -n "$ver" && "$ver" -ge 17 ]]; then
      jdk="$candidate"
      break
    fi
  fi
done
jdk=${jdk:-/usr/lib/jvm/java-17-openjdk-amd64}

output=${1:-"$root/dist/mobile/DeepBot-Android.apk"}

nsh check "$root/apps/mobile"

mkdir -p "$(dirname "$output")" "$root/apps/mobile/.nsh"
build=$(mktemp -d "$root/apps/mobile/.nsh/android-build.XXXXXX")
trap 'rm -rf -- "$build"' EXIT
mkdir -p "$build"/{assets/nsh,classes,dex}
nsh build "$root/apps/mobile" --release --out "$build/bundle"
cp "$build/bundle"/{app.json,bundle.nshc,capabilities.json} "$build/assets/nsh/"
unzip -pq "$aar" classes.jar > "$build/nsh.jar"
"$jdk/bin/javac" --release 11 -cp "$platform:$build/nsh.jar" -d "$build/classes" "$hostdir"/java/app/deepbot/mobile/*.java
"$jdk/bin/jar" cf "$build/host.jar" -C "$build/classes" .
JAVA_HOME="$jdk" "$bt/d8" --release --min-api 28 --lib "$platform" --output "$build/dex" "$build/host.jar" "$build/nsh.jar"
"$bt/aapt2" compile --dir "$hostdir/res" -o "$build/res.zip"
"$bt/aapt2" link --manifest "$hostdir/AndroidManifest.xml" -I "$platform" -A "$build/assets" -o "$build/base.apk" "$build/res.zip"
python3 - "$build" "$aar" <<'PY'
from pathlib import Path
from zipfile import ZipFile, ZIP_STORED
import sys
build = Path(sys.argv[1])
with ZipFile(build/'base.apk','a') as apk, ZipFile(sys.argv[2]) as aar:
    for dex in sorted((build/'dex').glob('*.dex')):
        apk.write(dex,dex.name)
    for abi in ('arm64-v8a','x86_64'):
        apk.writestr('lib/'+abi+'/libnsh.so',aar.read('jni/'+abi+'/libnsh.so'),compress_type=ZIP_STORED)
PY
"$bt/zipalign" -P 16 -f 4 "$build/base.apk" "$build/aligned.apk"
keystore=${ANDROID_KEYSTORE:-"$HOME/.android/debug.keystore"}
if [[ -z ${ANDROID_KEYSTORE:-} && ! -f $keystore ]]; then
  mkdir -p "$(dirname "$keystore")"
  "$jdk/bin/keytool" -genkeypair -keystore "$keystore" -alias androiddebugkey -storepass android -keypass android -keyalg RSA -validity 10000 -dname 'CN=Android Debug'
fi
if [[ -n ${ANDROID_KEYSTORE:-} ]]; then
  signing=(--ks-key-alias "${ANDROID_KEY_ALIAS:?}" --ks-pass env:ANDROID_STORE_PASSWORD --key-pass env:ANDROID_KEY_PASSWORD)
else
  signing=(--ks-key-alias androiddebugkey --ks-pass pass:android --key-pass pass:android)
fi
JAVA_HOME="$jdk" "$bt/apksigner" sign --ks "$keystore" "${signing[@]}" --v2-signing-enabled true --v3-signing-enabled true --v4-signing-enabled false --out "$output" "$build/aligned.apk"
"$bt/apksigner" verify --verbose "$output"
"$bt/zipalign" -c -P 16 4 "$output"

sha256sum "$output"
