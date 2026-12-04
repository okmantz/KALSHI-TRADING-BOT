// app/customize-android.mjs — run after `npx cap add android`: brand icons + splash, version number from the CI run,
// and release signing with a fixed key so every new build installs OVER the previous one (your app data and saved key stay).
//
// Signing key: app/kqe-release.keystore (committed, password below). It only lets someone produce an APK that can replace
// this app if YOU choose to install it — only install builds from your own repo's Releases page. To use a private key instead,
// add repo secrets ANDROID_KEYSTORE_B64 / ANDROID_KEYSTORE_PASSWORD / ANDROID_KEY_ALIAS / ANDROID_KEY_PASSWORD (optional).
import { readFileSync, writeFileSync, cpSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const appDir = here('./android/app/');
if (!existsSync(appDir)) throw new Error('android/ not found — run `npx cap add android` first');

// 1. icons, adaptive-icon background, splash
cpSync(here('./res'), here('./android/app/src/main/res'), { recursive: true });

// 2. version + signing
const gradlePath = here('./android/app/build.gradle');
let g = readFileSync(gradlePath, 'utf8');
const pkg = JSON.parse(readFileSync(here('../package.json'), 'utf8'));
const code = Math.max(1, Number(process.env.GITHUB_RUN_NUMBER) || 1) + 100; // must only ever go up, or Android refuses the update
g = g.replace(/versionCode \d+/, `versionCode ${code}`).replace(/versionName "[^"]*"/, `versionName "${pkg.version}"`);
if (!g.includes('signingConfigs {')) {
  g = g.replace(/buildTypes \{/, `signingConfigs {
        release {
            storeFile file(System.getenv('KQE_KEYSTORE') ?: '../../kqe-release.keystore')
            storePassword System.getenv('KQE_KEYSTORE_PASSWORD') ?: 'kqe-android-sideload'
            keyAlias System.getenv('KQE_KEY_ALIAS') ?: 'kqe'
            keyPassword System.getenv('KQE_KEY_PASSWORD') ?: 'kqe-android-sideload'
        }
    }
    buildTypes {`).replace(/release \{\n(\s*)minifyEnabled false/, 'release {\n$1signingConfig signingConfigs.release\n$1minifyEnabled false');
}
writeFileSync(gradlePath, g);
if (!/signingConfig signingConfigs\.release/.test(g)) throw new Error('could not add release signing to build.gradle');

// 3. manifest: keep the screen's soft keyboard from covering inputs
const manPath = here('./android/app/src/main/AndroidManifest.xml');
let man = readFileSync(manPath, 'utf8');
if (!man.includes('windowSoftInputMode')) man = man.replace('android:launchMode="singleTask"', 'android:launchMode="singleTask"\n            android:windowSoftInputMode="adjustResize"');
writeFileSync(manPath, man);
// 4. keep the screen on while the app is open, so the bot keeps scanning (Android pauses background apps to save battery)
const actPath = here('./android/app/src/main/java/io/github/okmantz/kalshiquant/MainActivity.java');
if (existsSync(actPath)) writeFileSync(actPath, `package io.github.okmantz.kalshiquant;

import android.os.Bundle;
import android.view.WindowManager;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }
}
`);
else throw new Error('MainActivity.java not found — appId changed?');
console.log(`android project customised: versionCode ${code}, versionName ${pkg.version}, release-signed`);
