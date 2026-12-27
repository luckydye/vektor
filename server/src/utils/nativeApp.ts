export interface NativeApp {
  version: string;
  platform: string;
}

export interface AndroidAssistantStatus {
  available: boolean;
  held: boolean;
}

/** Progress of one on-device dictation, from the `vektor-assistant-recognition` event. */
export type AndroidAssistantRecognition =
  | { state: "recording" | "transcribing" | "empty" }
  /** The words so far, while the user is still speaking. */
  | { state: "partial"; text: string }
  | { state: "transcript"; text: string }
  | { state: "error"; text: string };

export interface AndroidAssistant {
  readonly status: AndroidAssistantStatus | null;
  refreshStatus(): void;
  requestRole(): void;
  /** Recognises one utterance on the phone, offline (dictation); results arrive as recognition events. */
  listen(): void;
  stopListening(): void;
}

export interface NativeMount {
  spaceId: string;
  spaceSlug: string;
  writable: boolean;
  status: "mounting" | "mounted" | "unmounting" | "needs-credentials" | "failed";
  path?: string;
  error?: string;
}

export interface NativeMountsPayload {
  mounts: NativeMount[];
  revoke: string[];
  error?: string;
}

type NativeAppMessage =
  | { type: "mountsRequest" }
  | {
      type: "mount";
      spaceId: string;
      spaceSlug: string;
      writable: boolean;
      token?: string;
      tokenId?: string;
    }
  | { type: "tokenRevoked"; tokenId: string }
  | { type: "browserSignIn" }
  | { type: "unmount"; spaceId: string }
  | { type: "revealMount"; spaceId: string };

declare global {
  interface Window {
    vektorApp?: NativeApp;
    vektorAndroid?: {
      app(): string;
      /** Hands the assistant overlay (its own process) the bot, as `AndroidAssistantTarget` JSON. */
      setAssistantTarget(json: string): void;
      /** The Vektor hosts the app knows, as `MobileHosts` JSON. */
      hosts(): string;
      /** Loads one of the known hosts; unknown URLs are refused. */
      switchHost(url: string): void;
      /** The app's own host picker, where new hosts are added. */
      openHostPicker(): void;
      /** Writes a file to the device's Downloads folder; `data` is base64. */
      saveFile(name: string, data: string): void;
    };
    vektorAssistant?: AndroidAssistant;
    ipc?: { postMessage(message: string): void };
    vektorLocation?: Geolocation & {
      readonly background: boolean;
      setBackground(enabled: boolean): void;
    };
  }
}

export function nativeApp(): NativeApp | undefined {
  if (typeof window === "undefined") return undefined;
  if (window.vektorAndroid) return JSON.parse(window.vektorAndroid.app()) as NativeApp;
  return window.vektorApp;
}

export function desktopApp(): NativeApp | undefined {
  const app = nativeApp();
  return app && app.platform !== "ios" && app.platform !== "android" ? app : undefined;
}

export function mobileApp(): NativeApp | undefined {
  const app = nativeApp();
  return app && (app.platform === "ios" || app.platform === "android") ? app : undefined;
}

/** The Vektor servers the Android app can switch between, by origin. */
export interface MobileHosts {
  hosts: string[];
  current: string;
}

/** The Android app's hosts, or undefined outside the app. Client only: call after mount. */
export function mobileHosts(): MobileHosts | undefined {
  if (typeof window === "undefined" || !window.vektorAndroid) return undefined;
  return JSON.parse(window.vektorAndroid.hosts()) as MobileHosts;
}

export function switchMobileHost(url: string): void {
  if (!window.vektorAndroid) throw new Error("not running in the Android app");
  window.vektorAndroid.switchHost(url);
}

export function openMobileHostPicker(): void {
  if (!window.vektorAndroid) throw new Error("not running in the Android app");
  window.vektorAndroid.openHostPicker();
}

/** Android's WebView can't download `blob:` URLs, so the app takes the bytes. */
export async function saveInAndroidApp(blob: Blob, fileName: string): Promise<void> {
  if (!window.vektorAndroid) throw new Error("not running in the Android app");
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  window.vektorAndroid.saveFile(fileName, dataUrl.slice(dataUrl.indexOf(",") + 1));
}

export function androidAssistant(): AndroidAssistant | undefined {
  if (typeof window === "undefined") return undefined;
  return window.vektorAssistant;
}

export function postToNativeApp(message: NativeAppMessage) {
  if (!window.ipc) throw new Error("not running in the desktop app");
  window.ipc.postMessage(JSON.stringify(message));
}
