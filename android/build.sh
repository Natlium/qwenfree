#!/bin/bash
# QwenFree Android build (no Gradle; aapt2 + javac + d8 + apksigner)
#
# Required environment:
#   ANDROID_SDK_ROOT  Android SDK directory (with build-tools and platforms)
#   KEYSTORE          Path to your signing keystore
#   KEYSTORE_PASS     Keystore / key password
# Optional:
#   BUILD_TOOLS_VERSION  default: 35.0.0
#   PLATFORM_VERSION     default: android-35
#   JAVA_HOME            JDK directory (javac must be on PATH otherwise)
set -e
cd "$(dirname "$0")"

: "${ANDROID_SDK_ROOT:?set ANDROID_SDK_ROOT}"
: "${KEYSTORE:?set KEYSTORE}"
: "${KEYSTORE_PASS:?set KEYSTORE_PASS}"
BT="$ANDROID_SDK_ROOT/build-tools/${BUILD_TOOLS_VERSION:-35.0.0}"
AJ="$ANDROID_SDK_ROOT/platforms/${PLATFORM_VERSION:-android-35}/android.jar"
if [ -n "${JAVA_HOME:-}" ]; then export PATH="$JAVA_HOME/bin:$PATH"; fi

if [ ! -d "$BT" ]; then echo "build-tools not found: $BT" >&2; exit 1; fi
if [ ! -f "$AJ" ]; then echo "platform not found: $AJ" >&2; exit 1; fi

# v6.0: アプリ本体は HTTPS の https://room-chat.natlium0000.workers.dev/ を開くため、
# リポジトリ直下の index.html を同梱する必要はない。
# もし index.html があれば（オフライン時のフォールバック用に）任意で assets/ に入れる。
mkdir -p assets
if [ -f ../index.html ]; then
  cp ../index.html assets/index.html
  echo "assets/index.html: ../index.html を同梱しました（任意のフォールバック）"
else
  echo "assets/index.html: なし（HTTPS 版を直接開くので問題ありません）"
fi

rm -rf out && mkdir out
"$BT/aapt2" compile --dir res -o out/res.zip
javac -source 8 -target 8 -bootclasspath "$AJ" -cp "$AJ" -d out $(find src -name '*.java')
"$BT/d8" --output out out/jp/ashisu/qwenfreelocal/*.class
"$BT/aapt2" link -o app-unsigned.apk --manifest AndroidManifest.xml -I "$AJ" \
  --min-sdk-version 29 --target-sdk-version 35 out/res.zip
(cd out && zip -q ../app-unsigned.apk classes.dex)
# assets/ が .gitkeep だけ（＝空）でも失敗しないようにする
if [ -n "$(ls -A assets 2>/dev/null | grep -v '^.gitkeep$')" ]; then
  zip -q -r app-unsigned.apk assets -x 'assets/.gitkeep'
else
  echo "assets/ は空です（同梱する Web ファイルなし）"
fi

# v6.10.4-ndk: ネイティブ llama.cpp（libqwenfree_llama.so）があれば APK に同梱する。
#   NATIVE_LIB 環境変数でパス指定、または android/lib/arm64-v8a/libqwenfree_llama.so を自動検出。
#   .so が無い場合は従来どおり（Termux 併用版）の APK になる。
NATIVE_LIB_PATH="${NATIVE_LIB:-}"
if [ -z "$NATIVE_LIB_PATH" ] && [ -f "lib/arm64-v8a/libqwenfree_llama.so" ]; then
  NATIVE_LIB_PATH="lib/arm64-v8a/libqwenfree_llama.so"
fi
if [ -n "$NATIVE_LIB_PATH" ] && [ -f "$NATIVE_LIB_PATH" ]; then
  rm -rf native-lib-staging
  mkdir -p native-lib-staging/lib/arm64-v8a
  cp "$NATIVE_LIB_PATH" native-lib-staging/lib/arm64-v8a/libqwenfree_llama.so
  # 非圧縮（-0）で格納し、後段の zipalign -P 16 で 16KB ページ境界に揃える
  (cd native-lib-staging && zip -q -0 -r ../app-unsigned.apk lib)
  echo "lib/arm64-v8a/libqwenfree_llama.so: 同梱しました ($(wc -c < "$NATIVE_LIB_PATH") bytes)"
else
  echo "libqwenfree_llama.so: なし（Termux 併用版としてビルド）"
fi
"$BT/zipalign" -f -P 16 4 app-unsigned.apk app-aligned.apk
rm -rf native-lib-staging
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "pass:$KEYSTORE_PASS" \
  --key-pass "pass:$KEYSTORE_PASS" --out QwenFree.apk app-aligned.apk
"$BT/apksigner" verify QwenFree.apk
"$BT/aapt2" dump badging QwenFree.apk | head -8
ls -la QwenFree.apk
