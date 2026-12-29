import { type Accessor, createSignal, onCleanup, onMount } from "solid-js";
import { desktopApp, type NativeHosts, postToNativeApp } from "#utils/nativeApp.ts";

/** The app's hosts, known after mount; undefined outside the Android and desktop apps. */
export function useNativeHosts(): Accessor<NativeHosts | undefined> {
  const [hosts, setHosts] = createSignal<NativeHosts>();

  onMount(() => {
    if (window.vektorAndroid) {
      setHosts(JSON.parse(window.vektorAndroid.hosts()) as NativeHosts);
      return;
    }
    if (!desktopApp()) return;
    const onHosts = (event: Event) =>
      setHosts((event as CustomEvent<NativeHosts>).detail);
    window.addEventListener("vektor-app:hosts", onHosts);
    onCleanup(() => window.removeEventListener("vektor-app:hosts", onHosts));
    postToNativeApp({ type: "hostsRequest" });
  });

  return hosts;
}
