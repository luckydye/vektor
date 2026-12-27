import { saveInAndroidApp } from "#utils/nativeApp.ts";

export async function downloadBlob(blob: Blob, fileName: string): Promise<void> {
  if (window.vektorAndroid) {
    await saveInAndroidApp(blob, fileName);
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(a.href);
}
