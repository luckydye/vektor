/** What the desktop and the mobile app inject before any page script runs. */
export interface NativeApp {
  version: string;
  /** Rust's `std::env::consts::OS`, e.g. "macos", "ios" or "android". */
  platform: string;
}

/** A space mounted as a folder by the desktop app. */
export interface NativeMount {
  spaceId: string;
  spaceSlug: string;
  writable: boolean;
  status: "mounting" | "mounted" | "unmounting" | "needs-credentials" | "failed";
  /** Set while mounted. */
  path?: string;
  /** Why mounting failed, or why the last unmount of a still mounted space did not go through. */
  error?: string;
}

/** The `vektor-app:mounts` event's detail. */
export interface NativeMountsPayload {
  mounts: NativeMount[];
  /** Tokens of removed mounts, to delete and then confirm with `tokenRevoked`. */
  revoke: string[];
  /** A failure that belongs to no mount anymore, e.g. cleaning up a removed one. */
  error?: string;
}

/** Messages the desktop app accepts; it answers state requests with a `vektor-app:mounts` event. */
export type NativeAppMessage =
  | { type: "mountsRequest" }
  | {
      type: "mount";
      spaceId: string;
      spaceSlug: string;
      writable: boolean;
      /** Only when the app reported `needs-credentials`; it keeps the token in the keychain. */
      token?: string;
      /** Sent with `token`, so the app can have it revoked when the mount is removed. */
      tokenId?: string;
    }
  | { type: "tokenRevoked"; tokenId: string }
  /** Sign in through the system browser; the app then loads the resulting session itself. */
  | { type: "browserSignIn" }
  | { type: "unmount"; spaceId: string }
  | { type: "revealMount"; spaceId: string };

declare global {
  interface Window {
    vektorApp?: NativeApp;
    /**
     * The Android app's stand-in for `vektorApp`: Android's WebView cannot run a script before the
     * page's own, but its bridge objects are there from the start. They only carry methods.
     */
    vektorAndroid?: { app(): string };
    /** The app's message channel. */
    ipc?: { postMessage(message: string): void };
    /** The mobile app's location provider; undefined in a browser, SSR, and the desktop app. */
    vektorLocation?: Geolocation & {
      readonly background: boolean;
      setBackground(enabled: boolean): void;
    };
  }
}

/** The app hosting this page; undefined in a regular browser and during SSR. */
export function nativeApp(): NativeApp | undefined {
  if (typeof window === "undefined") return undefined;
  if (window.vektorAndroid) return JSON.parse(window.vektorAndroid.app()) as NativeApp;
  return window.vektorApp;
}

/** The desktop app, which mounts spaces as folders; undefined in the mobile app and in a browser. */
export function desktopApp(): NativeApp | undefined {
  const app = nativeApp();
  return app && app.platform !== "ios" && app.platform !== "android" ? app : undefined;
}

/** Whether the page runs in the iOS or Android app. */
export function mobileApp(): NativeApp | undefined {
  const app = nativeApp();
  return app && (app.platform === "ios" || app.platform === "android") ? app : undefined;
}

export function postToNativeApp(message: NativeAppMessage) {
  if (!window.ipc) throw new Error("not running in the desktop app");
  window.ipc.postMessage(JSON.stringify(message));
}
