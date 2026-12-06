import { createSignal, onCleanup, onMount } from "solid-js";
import { api, type Space } from "#api/client.ts";
import {
  type NativeMount,
  type NativeMountsPayload,
  postToNativeApp,
} from "#utils/nativeApp.ts";

export function useDesktopMounts() {
  const [mounts, setMounts] = createSignal<NativeMount[]>([]);
  const [error, setError] = createSignal<string | null>(null);
  const [appError, setAppError] = createSignal<string | null>(null);
  const revoking = new Set<string>();

  async function revoke(tokenIds: string[]) {
    const pending = tokenIds.filter((id) => !revoking.has(id));
    if (pending.length === 0) return;
    for (const id of pending) revoking.add(id);
    try {
      const { tokens } = await api.personalAccessTokens.get();
      for (const id of pending) {
        const listed = tokens.find((token) => token.id === id);
        if (listed) await api.personalAccessTokens.delete(listed.spaceId, id);
        postToNativeApp({ type: "tokenRevoked", tokenId: id });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      for (const id of pending) revoking.delete(id);
    }
  }

  onMount(() => {
    const onMounts = (event: Event) => {
      const payload = (event as CustomEvent<NativeMountsPayload>).detail;
      setMounts(payload.mounts);
      setAppError(payload.error ?? null);
      void revoke(payload.revoke);
    };
    window.addEventListener("vektor-app:mounts", onMounts);
    onCleanup(() => window.removeEventListener("vektor-app:mounts", onMounts));
    postToNativeApp({ type: "mountsRequest" });
  });

  function mount(space: Space, writable: boolean) {
    setError(null);
    postToNativeApp({
      type: "mount",
      spaceId: space.id,
      spaceSlug: space.slug,
      writable,
    });
  }

  async function authorize(mount: NativeMount) {
    setError(null);
    try {
      const { id, token } = await api.personalAccessTokens.create({
        name: "Vektor Desktop",
        spaceId: mount.spaceId,
        expiresInDays: null,
      });
      postToNativeApp({
        type: "mount",
        spaceId: mount.spaceId,
        spaceSlug: mount.spaceSlug,
        writable: mount.writable,
        token,
        tokenId: id,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return {
    mounts,
    error: () => error() ?? appError(),
    mount,
    authorize,
    unmount: (spaceId: string) => postToNativeApp({ type: "unmount", spaceId }),
    reveal: (spaceId: string) => postToNativeApp({ type: "revealMount", spaceId }),
  };
}
