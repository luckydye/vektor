export interface NativeApp {
  version: string;
  platform: string;
}

export interface AndroidAssistantStatus {
  available: boolean;
  held: boolean;
}

export interface AndroidAssistantInvocation {
  source: string;
}

export interface AndroidAssistant {
  readonly status: AndroidAssistantStatus | null;
  takeInvocation(): AndroidAssistantInvocation | null;
  refreshStatus(): void;
  requestRole(): void;
  startAudio(): void;
  stopAudio(): void;
  speak(text: string): void;
  stopSpeaking(): void;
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
    vektorAndroid?: { app(): string };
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

export function androidAssistant(): AndroidAssistant | undefined {
  if (typeof window === "undefined") return undefined;
  return window.vektorAssistant;
}

export function postToNativeApp(message: NativeAppMessage) {
  if (!window.ipc) throw new Error("not running in the desktop app");
  window.ipc.postMessage(JSON.stringify(message));
}
