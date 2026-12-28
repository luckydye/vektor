import { createSignal, onMount, Show } from "solid-js";
import { t } from "#utils/lang.ts";
import { nativeApp, postToNativeApp } from "#utils/nativeApp.ts";
import { Button } from "./Button.tsx";

interface Props {
  lang: string;
  signInPath: string;
}

/** Sends a browser on to the issuer; the app stays here, as it signs in through the system browser. */
export function IssuerLogin(props: Props) {
  const [inApp, setInApp] = createSignal(false);
  const [signingIn, setSigningIn] = createSignal(false);

  onMount(() => {
    if (nativeApp()) setInApp(true);
    else window.location.replace(props.signInPath);
  });

  function signInWithBrowser() {
    postToNativeApp({ type: "browserSignIn" });
    setSigningIn(true);
  }

  return (
    <Show when={inApp()}>
      <div class="w-full max-w-[360px] space-y-5">
        <h2
          class="font-semibold text-neutral-900"
          style={{
            "font-size": "1.6rem",
            "line-height": "1.2",
            "letter-spacing": "-0.02em",
          }}
        >
          {t("Sign in to your workspace", props.lang)}
        </h2>
        <Button
          text={t("Continue with SSO", props.lang)}
          class="w-full justify-center px-6 py-3 text-base"
          onClick={signInWithBrowser}
        />
        <Show when={signingIn()}>
          <p class="text-center text-neutral-500 text-size-medium">
            {t("Continue signing in in your browser.", props.lang)}
          </p>
        </Show>
      </div>
    </Show>
  );
}
