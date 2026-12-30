import { createSignal, For, Show } from "solid-js";
import { authClient } from "#composeables/auth-client.ts";
import { type TranslationKey, t } from "#utils/lang.ts";
import { Button } from "./Button.tsx";

const SCOPE_LABELS: Record<string, TranslationKey> = {
  openid: "See who you are",
  profile: "See your name and email",
  email: "See your email address",
  offline_access: "Stay connected without asking again",
};

const KNOWN_SCOPES = new Set(Object.keys(SCOPE_LABELS));

interface Props {
  lang: string;
  clientId: string;
  scope: string;
}

export function Consent(props: Props) {
  const translate = (key: TranslationKey) => t(key, props.lang);

  const [clientName, setClientName] = createSignal(props.clientId);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");

  const scopes = () => props.scope.split(" ").filter(Boolean);

  void authClient
    .$fetch<{ name?: string }>("/oauth2/public-client", {
      query: { client_id: props.clientId },
    })
    .then(({ data }) => {
      if (data?.name) setClientName(data.name);
    })
    .catch(() => {});

  async function decide(accept: boolean) {
    setLoading(true);
    setError("");
    try {
      const { data, error } = await authClient.$fetch<{ url?: string }>(
        "/oauth2/consent",
        {
          method: "POST",
          body: { accept },
        },
      );
      if (error) {
        setError(error.message || translate("Something went wrong"));
        setLoading(false);
        return;
      }
      // On to the MCP client, with the code or the refusal.
      if (data?.url) {
        window.location.href = data.url;
      } else {
        setError(translate("Something went wrong"));
        setLoading(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : translate("Something went wrong"));
      setLoading(false);
    }
  }

  return (
    <div class="w-full max-w-[400px] space-y-6">
      <div class="flex items-center gap-2.5">
        <div class="flex h-7 w-7 items-center justify-center rounded-lg bg-primary-500">
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 16 16" fill="none">
            <path
              d="M2 2.5L8 13.5L14 2.5"
              stroke="white"
              stroke-width="2.25"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </div>
        <span class="font-semibold text-neutral-900" style="font-size: 15px">
          Vektor
        </span>
      </div>

      <div>
        <h2
          class="font-semibold text-neutral-900"
          style="font-size: 1.6rem; line-height: 1.2"
        >
          {translate("Connect to Vektor?")}
        </h2>
        <p class="mt-1.5 text-neutral-500 text-size-medium">
          {translate("This app wants to use Vektor with your account:")}
        </p>
        <p class="mt-2 font-medium text-neutral-900">{clientName()}</p>
      </div>

      <ul class="space-y-2">
        <For each={scopes()}>
          {(scope) => (
            <li class="flex items-start gap-2 text-neutral-700 text-size-medium">
              <svg
                aria-hidden="true"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                class="mt-0.5 flex-none"
              >
                <path
                  d="M20 6L9 17l-5-5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
              {KNOWN_SCOPES.has(scope) ? translate(SCOPE_LABELS[scope]) : scope}
            </li>
          )}
        </For>
      </ul>

      <Show when={error()}>
        <div class="rounded-sm bg-red-50 p-2 text-red-600 text-size-medium">
          {error()}
        </div>
      </Show>

      <div class="flex gap-3">
        <Button
          text={translate("Don't allow")}
          variant="secondary"
          class="flex-1 justify-center px-6 py-3"
          onClick={() => void decide(false)}
          disabled={loading()}
        />
        <Button
          text={loading() ? translate("Loading...") : translate("Allow")}
          class="flex-1 justify-center px-6 py-3"
          onClick={() => void decide(true)}
          disabled={loading()}
        />
      </div>
    </div>
  );
}
