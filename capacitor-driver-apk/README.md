# DenTrust Driver Android APK (Capacitor Wrapper)

## Overview
Wraps the live `/driver-app` (`https://dentrust-pos.onrender.com/driver-app`) inside a native Android Capacitor shell with foreground/background GPS geolocation permissions.

## Build Steps (Android Studio / Capacitor CLI)
1. Install dependencies in this folder:
   ```bash
   npm init -y
   npm install @capacitor/core @capacitor/cli @capacitor/android @capacitor/geolocation
   npx cap add android
   ```
2. Add location permissions in `android/app/src/main/AndroidManifest.xml`:
   - `ACCESS_FINE_LOCATION`
   - `ACCESS_COARSE_LOCATION`
   - `ACCESS_BACKGROUND_LOCATION`
3. Sync and open Android Studio to build the signed `.apk`:
   ```bash
   npx cap sync android
   npx cap open android
   ```
