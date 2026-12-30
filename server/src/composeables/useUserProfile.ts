import { type Accessor, createSignal } from "solid-js";
import { clearSessionCache, getSession } from "#composeables/auth-client.ts";
import { config, LOCAL_USER } from "#config";

type UserProfile = {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  email: string;
  emailVerified: boolean;
  name: string;
  image?: string | null | undefined;
};

const [browserUser, setBrowserUser] = createSignal<UserProfile>();
let browserLoading = false;

async function loadUserSession(): Promise<void> {
  if (config().NO_AUTH === "1") {
    setBrowserUser(LOCAL_USER);
    return;
  }

  try {
    const { data: session } = await getSession();
    setBrowserUser(session?.user);
  } catch (error) {
    console.error("Failed to load user session:", error);
    setBrowserUser(undefined);
  }
}

export function patchUserProfile(
  patch: Partial<Pick<UserProfile, "name" | "image">>,
): void {
  clearSessionCache();
  setBrowserUser((current) => (current ? { ...current, ...patch } : current));
}

export function useUserProfile(): Accessor<UserProfile | undefined> {
  if (typeof window === "undefined") return () => undefined;

  if (!browserLoading) {
    browserLoading = true;
    void loadUserSession();
  }

  return browserUser;
}
