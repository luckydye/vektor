#!/usr/bin/env bash
# Build vektor-mobile for Android (arm64) and assemble a signed APK at
# mobile/target/aarch64-linux-android/<profile>/bundle/Vektor.apk, without Gradle:
# the app is a NativeActivity subclass (mobile/android) holding the WebView, so
# the SDK build tools compile and package everything directly.
# VEKTOR_URL (baked in) picks the server; production when unset.
# Usage: bundle-android.sh [--release] [extra cargo build args]
set -euo pipefail
cd "$(dirname "$0")/.."
# A RUSTUP_TOOLCHAIN override would beat rust-toolchain.toml.
unset RUSTUP_TOOLCHAIN

SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
NDK="$SDK/ndk/$(ls "$SDK/ndk" | sort -V | tail -1)"
BUILD_TOOLS="$SDK/build-tools/$(ls "$SDK/build-tools" | sort -V | tail -1)"
PLATFORM_SDK=36
ANDROID_JAR="$SDK/platforms/android-$PLATFORM_SDK/android.jar"
[[ -f "$ANDROID_JAR" ]] || { echo "missing $ANDROID_JAR (install platform android-$PLATFORM_SDK)" >&2; exit 1; }
# Android 11: the safe area comes from `WindowInsets.getInsets` (API 30).
MIN_SDK=30
API=31

IDENTIFIER="de.vektor.app"
TARGET="aarch64-linux-android"
ABI="arm64-v8a"
VERSION="${ANDROID_VERSION_NAME:-$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml | head -1)}"
# Must grow with every release, or Android refuses the update.
VERSION_CODE="${ANDROID_VERSION_CODE:-1}"
[[ -n "$VERSION" ]] || { echo "no version in mobile/Cargo.toml" >&2; exit 1; }
# Plain HTTP only for a development server.
CLEARTEXT=false
[[ "${VEKTOR_URL:-}" == http://* ]] && CLEARTEXT=true

# javac, d8 and apksigner run on Java: the JDK bundled with Android Studio
# unless JAVA_HOME is set.
export JAVA_HOME="${JAVA_HOME:-/Applications/Android Studio.app/Contents/jbr/Contents/Home}"

PROFILE="debug"
[[ "${1:-}" == "--release" ]] && PROFILE="release"

TOOLCHAIN="$NDK/toolchains/llvm/prebuilt/$(ls "$NDK/toolchains/llvm/prebuilt" | head -1)"
export CC_aarch64_linux_android="$TOOLCHAIN/bin/aarch64-linux-android$API-clang"
export CXX_aarch64_linux_android="$TOOLCHAIN/bin/aarch64-linux-android$API-clang++"
export AR_aarch64_linux_android="$TOOLCHAIN/bin/llvm-ar"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$CC_aarch64_linux_android"
cargo build --lib --target "$TARGET" "$@"

OUT="target/$TARGET/$PROFILE/bundle"
WORK="$OUT/work"
DEPS="target/android-deps"
python3 scripts/fetch-android-deps.py "$DEPS"
rm -rf "$OUT"
mkdir -p "$WORK/res/values" "$WORK/res/values-night" "$WORK/res/xml" "$WORK/apk/lib/$ABI" "$WORK/gen"

# Native libraries: the app (stripped of its debug info) and the C++ runtime it links.
"$TOOLCHAIN/bin/llvm-strip" --strip-debug "target/$TARGET/$PROFILE/libvektor_mobile.so" \
  -o "$WORK/apk/lib/$ABI/libvektor_mobile.so"
cp "$TOOLCHAIN/sysroot/usr/lib/aarch64-linux-android/libc++_shared.so" "$WORK/apk/lib/$ABI/"

# An adaptive launcher icon: the mark on white, and the mark alone as the monochrome layer the
# launcher tints for themed icons (from a plain PNG it derives one, inverted).
mkdir -p "$WORK/res/mipmap-anydpi" "$WORK/res/drawable"
cp -R android/res/. "$WORK/res/"
cat > "$WORK/res/drawable/ic_launcher_foreground.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<inset xmlns:android="http://schemas.android.com/apk/res/android"
  android:drawable="@drawable/ic_launcher_mark" android:inset="16%" />
XML
# Themed icons draw their glyphs smaller than full-colour ones.
cat > "$WORK/res/drawable/ic_launcher_monochrome.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<inset xmlns:android="http://schemas.android.com/apk/res/android"
  android:drawable="@drawable/ic_launcher_mark" android:inset="24%" />
XML
cat > "$WORK/res/mipmap-anydpi/ic_launcher.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <background android:drawable="@android:color/white" />
  <foreground android:drawable="@drawable/ic_launcher_foreground" />
  <monochrome android:drawable="@drawable/ic_launcher_monochrome" />
</adaptive-icon>
XML
# Edge to edge from launch on: GPUI paints behind the transparent system bars. A light and a
# night theme: WebView answers `prefers-color-scheme` from the theme's `isLightTheme`.
app_theme() {
  cat > "$WORK/res/$1/styles.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<resources>
  <style name="Vektor" parent="@android:style/$2">
    <item name="android:windowBackground">$3</item>
    <item name="android:statusBarColor">@android:color/transparent</item>
    <item name="android:navigationBarColor">@android:color/transparent</item>
    <item name="android:windowLayoutInDisplayCutoutMode">always</item>
  </style>
</resources>
XML
}
app_theme values Theme.Material.Light.NoActionBar @android:color/white
app_theme values-night Theme.Material.NoActionBar "#202020"
# The assistant overlay: holding the power button opens AssistantSession over the current app.
cat > "$WORK/res/xml/interaction_service.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<voice-interaction-service xmlns:android="http://schemas.android.com/apk/res/android"
    android:sessionService="de.vektor.app.VektorInteractionService\$Sessions"
    android:recognitionService="de.vektor.app.VektorInteractionService\$Recognition"
    android:supportsAssist="true"
    android:supportsLaunchVoiceAssistFromKeyguard="true" />
XML
# Android Auto: declares that Vektor provides a templated Car App.
cat > "$WORK/res/xml/automotive_app_desc.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<automotiveApp>
  <uses name="template" />
</automotiveApp>
XML
cat > "$WORK/AndroidManifest.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="$IDENTIFIER"
    android:versionCode="$VERSION_CODE"
    android:versionName="$VERSION">
  <uses-sdk android:minSdkVersion="$MIN_SDK" android:targetSdkVersion="$PLATFORM_SDK" />
  <uses-permission android:name="android.permission.INTERNET" />
  <!-- The places map records the device's position, also from a foreground service. -->
  <uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />
  <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />
  <uses-permission android:name="android.permission.ACCESS_BACKGROUND_LOCATION" />
  <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
  <uses-permission android:name="android.permission.FOREGROUND_SERVICE_LOCATION" />
  <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
  <!-- Dictation records from the page's microphone, see VektorActivity. -->
  <uses-permission android:name="android.permission.RECORD_AUDIO" />
  <uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
  <!-- Android Auto full-canvas Surface rendering (personal/sideloaded build). -->
  <uses-permission android:name="androidx.car.app.NAVIGATION_TEMPLATES" />
  <uses-permission android:name="androidx.car.app.ACCESS_SURFACE" />
  <uses-feature android:glEsVersion="0x00030000" android:required="true" />
  <!-- Lets the app find the system text-to-speech engine and Android Auto host on Android 11+. -->
  <queries>
    <intent>
      <action android:name="android.intent.action.TTS_SERVICE" />
    </intent>
    <provider
        android:name="androidx.car.app.connection.provider"
        android:authorities="androidx.car.app.connection" />
  </queries>
  <!-- Back reaches the WebView as a key event rather than predictive back,
       which would finish the activity. -->
  <application
      android:label="Vektor"
      android:icon="@mipmap/ic_launcher"
      android:appComponentFactory="androidx.core.app.CoreComponentFactory"
      android:extractNativeLibs="true"
      android:theme="@style/Vektor"
      android:usesCleartextTraffic="$CLEARTEXT"
      android:enableOnBackInvokedCallback="false">
    <!-- Android Auto Car App descriptor and minimum supported Car API level. -->
    <meta-data
        android:name="com.google.android.gms.car.application"
        android:resource="@xml/automotive_app_desc" />
    <meta-data
        android:name="androidx.car.app.minCarApiLevel"
        android:value="1" />
    <!-- Every configuration change the app can take without being recreated:
         a recreated activity restarts the app process (see mobile/src/android.rs). -->
    <activity
        android:name="de.vektor.app.VektorActivity"
        android:exported="true"
        android:launchMode="singleTask"
        android:configChanges="orientation|screenSize|screenLayout|smallestScreenSize|keyboardHidden|keyboard|navigation|uiMode|density|fontScale|fontWeightAdjustment|locale|layoutDirection|colorMode|mcc|mnc|touchscreen|grammaticalGender"
        android:windowSoftInputMode="adjustNothing">
      <meta-data android:name="android.app.lib_name" android:value="vektor_mobile" />
      <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
      </intent-filter>
      <!-- Bluetooth headset voice commands (e.g. Cardo). The assistant gesture opens the
           overlay through VektorInteractionService instead. -->
      <intent-filter>
        <action android:name="android.intent.action.VOICE_COMMAND" />
        <category android:name="android.intent.category.DEFAULT" />
      </intent-filter>
      <!-- The browser hands a sign-in back through this scheme (server/src/components/DesktopLogin.tsx). -->
      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="vektor-desktop" android:host="auth" />
      </intent-filter>
    </activity>
    <!-- Keeps location updates coming while the app is in the background. -->
    <service
        android:name="de.vektor.app.LocationService"
        android:exported="false"
        android:foregroundServiceType="location" />
    <!-- The assistant overlay, in its own process: GPUI runs once per process and the app's
         own window already has it. -->
    <service
        android:name="de.vektor.app.VektorInteractionService"
        android:process=":assistant"
        android:permission="android.permission.BIND_VOICE_INTERACTION"
        android:exported="true">
      <meta-data android:name="android.voice_interaction" android:resource="@xml/interaction_service" />
      <intent-filter>
        <action android:name="android.service.voice.VoiceInteractionService" />
      </intent-filter>
    </service>
    <service
        android:name="de.vektor.app.VektorInteractionService\$Sessions"
        android:process=":assistant"
        android:permission="android.permission.BIND_VOICE_INTERACTION"
        android:exported="true" />
    <service
        android:name="de.vektor.app.VektorInteractionService\$Recognition"
        android:process=":assistant"
        android:exported="true">
      <intent-filter>
        <action android:name="android.speech.RecognitionService" />
      </intent-filter>
    </service>
    <!-- Android Auto: talk to the configured Vektor bot from the car screen. -->
    <service
        android:name="de.vektor.app.VektorCarAppService"
        android:exported="true"
        android:label="Vektor"
        android:icon="@mipmap/ic_launcher">
      <intent-filter>
        <action android:name="androidx.car.app.CarAppService" />
        <category android:name="androidx.car.app.category.NAVIGATION" />
      </intent-filter>
    </service>
    <!-- Components merged from androidx.car.app and androidx.car.app:app-projected. -->
    <activity
        android:name="androidx.car.app.CarAppPermissionActivity"
        android:exported="false"
        android:theme="@android:style/Theme.Translucent.NoTitleBar" />
    <receiver
        android:name="androidx.car.app.notification.CarAppNotificationBroadcastReceiver"
        android:exported="false" />
    <service
        android:name="androidx.car.app.CarAppMetadataHolderService"
        android:enabled="false"
        android:exported="false"
        android:process="">
      <meta-data
          android:name="androidx.car.app.CarAppMetadataHolderService.CAR_HARDWARE_MANAGER"
          android:value="androidx.car.app.hardware.ProjectedCarHardwareManager" />
    </service>
  </application>
</manifest>
XML

"$BUILD_TOOLS/aapt2" compile --dir "$WORK/res" -o "$WORK/res.zip"
LIB_RES_ZIPS=()
idx=0
for dir in "$DEPS"/res/*; do
  [[ -d "$dir" ]] || continue
  idx=$((idx + 1))
  "$BUILD_TOOLS/aapt2" compile --dir "$dir" -o "$WORK/lib-res-$idx.zip"
  LIB_RES_ZIPS+=("$WORK/lib-res-$idx.zip")
done
EXTRA_PACKAGES="$(cat "$DEPS/extra-packages.txt")"
"$BUILD_TOOLS/aapt2" link -I "$ANDROID_JAR" --auto-add-overlay \
  --extra-packages "$EXTRA_PACKAGES" --java "$WORK/gen" \
  --manifest "$WORK/AndroidManifest.xml" \
  -o "$WORK/unsigned.apk" "$WORK/res.zip" "${LIB_RES_ZIPS[@]}"
# The activity, Android Auto service, and AndroidX Car App dependencies → classes*.dex.
mkdir -p "$WORK/classes"
DEP_JARS=("$DEPS"/jars/*.jar)
DEP_CP="$(IFS=:; echo "${DEP_JARS[*]}")"
"$JAVA_HOME/bin/javac" --release 11 -classpath "$ANDROID_JAR:$DEP_CP" -d "$WORK/classes" \
  $(find android "$WORK/gen" -name '*.java')
"$BUILD_TOOLS/d8" --min-api "$MIN_SDK" --lib "$ANDROID_JAR" --output "$WORK/apk" \
  $(find "$WORK/classes" -name '*.class') "${DEP_JARS[@]}"
# androidx.car.app reads `car-app-api.level` from the APK root via ClassLoader.getResourceAsStream.
unzip -qo "$DEPS"/jars/androidx.car.app_app_*.jar car-app-api.level -d "$WORK/apk"
(cd "$WORK/apk" && zip -qr ../unsigned.apk lib classes*.dex car-app-api.level)
"$BUILD_TOOLS/zipalign" -f -p 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"
# Releases are signed with the release key (ANDROID_KEYSTORE & co., see release.yml): Android
# only updates an app signed with the same key. Local builds use the SDK's debug key (created by
# Android Studio / the SDK tools).
if [[ -n "${ANDROID_KEYSTORE:-}" ]]; then
  KS="$ANDROID_KEYSTORE"
  : "${ANDROID_KEYSTORE_PASSWORD:?ANDROID_KEYSTORE needs ANDROID_KEYSTORE_PASSWORD}"
  : "${ANDROID_KEY_ALIAS:?ANDROID_KEYSTORE needs ANDROID_KEY_ALIAS}"
  KS_PASS="$ANDROID_KEYSTORE_PASSWORD"
  KEY_ALIAS="$ANDROID_KEY_ALIAS"
  KEY_PASS="${ANDROID_KEY_PASSWORD:-$ANDROID_KEYSTORE_PASSWORD}"
else
  KS="$HOME/.android/debug.keystore"
  KS_PASS=android
  KEY_ALIAS=androiddebugkey
  KEY_PASS=android
fi
# Passwords through the environment, so they stay out of the process list.
KS_PASS="$KS_PASS" KEY_PASS="$KEY_PASS" "$BUILD_TOOLS/apksigner" sign --ks "$KS" \
  --ks-pass env:KS_PASS --ks-key-alias "$KEY_ALIAS" --key-pass env:KEY_PASS \
  --v4-signing-enabled false --out "$OUT/Vektor.apk" "$WORK/aligned.apk"
rm -rf "$WORK"
echo "$OUT/Vektor.apk"
