import { For } from "solid-js";
import { Login, type LoginMethods } from "#components/Login.tsx";
import { t } from "#utils/lang.ts";

export interface LoginPageProps {
  lang: string;
  methods: LoginMethods;
  callbackURL: string;
  loginHint?: string;
}

function features(lang: string) {
  return [
    {
      label: t("Real-time collaboration across your whole team", lang),
      d: "M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M23 21v-2a4 4 0 0 0-3-3.87M9 7a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM16 3.13a4 4 0 0 1 0 7.75",
    },
    {
      label: t("Multiple spaces to organize teams and projects", lang),
      d: "M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2z",
    },
    {
      label: t("Rich editor with embeds, tables, and extensions", lang),
      d: "M12 20h9M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z",
    },
    {
      label: t("Self-hosted, ships as a single binary", lang),
      d: "M22 12h-4l-3 9L9 3l-3 9H2",
    },
  ];
}

export function LoginPage(props: LoginPageProps) {
  return (
    <div class="flex min-h-screen">
      {}
      <aside
        class="relative hidden w-[54%] flex-col justify-between overflow-hidden p-12 lg:flex xl:w-[52%]"
        style="background: linear-gradient(150deg, #2a1035 0%, #0e0415 100%)"
      >
        {}
        <div class="pointer-events-none absolute inset-0 overflow-hidden">
          <div
            class="absolute -top-40 -right-40 h-[560px] w-[560px] rounded-full"
            style="background: radial-gradient(circle, rgba(162,94,187,0.22) 0%, transparent 68%)"
          />
          <div
            class="absolute -bottom-32 -left-32 h-[420px] w-[420px] rounded-full"
            style="background: radial-gradient(circle, rgba(120,55,143,0.18) 0%, transparent 70%)"
          />
        </div>

        {}
        <div class="relative z-10 flex items-center gap-2.5">
          <div
            class="flex items-center justify-center rounded-lg p-1.5"
            style="background: rgba(255,255,255,0.1); border: 1px solid rgba(255,255,255,0.12)"
          >
            <img src="/favicon_light.png" alt="" width="28px" />
          </div>
          <span
            class="font-semibold text-white"
            style="font-size: 15px; letter-spacing: -0.01em"
          >
            Vektor
          </span>
        </div>

        {}
        <div class="relative z-10">
          <h1
            class="mb-4 font-bold text-white"
            style="font-size: 2.3rem; line-height: 1.18; letter-spacing: -0.03em"
          >
            {t("Your team's knowledge,", props.lang)}
            <br />
            {t("organized.", props.lang)}
          </h1>
          <p
            class="mb-10 leading-relaxed"
            style="font-size: 14px; color: #c2b6d4; line-height: 1.75"
          >
            {t(
              "A self-hosted documentation platform with real-time collaboration,",
              props.lang,
            )}
            <br />
            {t("rich editing, and zero external dependencies.", props.lang)}
          </p>

          <ul class="space-y-3">
            <For each={features(props.lang)}>
              {(feature) => (
                <li class="flex items-center gap-3">
                  <div
                    class="flex h-8 w-8 flex-none items-center justify-center rounded-lg"
                    style="background: rgba(255,255,255,0.07); border: 1px solid rgba(255,255,255,0.08)"
                  >
                    <svg
                      aria-hidden="true"
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="rgba(194,182,212,0.85)"
                      stroke-width="1.8"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    >
                      <path d={feature.d} />
                    </svg>
                  </div>
                  <span style="font-size: 13px; color: #c2b6d4">{feature.label}</span>
                </li>
              )}
            </For>
          </ul>
        </div>

        {}
        <div class="relative z-10">
          <p style="font-size: 11.5px; color: #56295f; letter-spacing: 0.02em">
            {t("Open source · Self-hosted · Privacy-first", props.lang)}
          </p>
        </div>
      </aside>

      {}
      <div class="flex flex-1 flex-col items-center justify-center px-8 py-16">
        <div class="w-full max-w-[360px]">
          {}
          <div class="mb-10 flex items-center gap-2.5 lg:hidden">
            <div class="flex h-7 w-7 items-center justify-center rounded-lg bg-primary-500">
              <svg
                aria-hidden="true"
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
              >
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

          <Login
            lang={props.lang}
            methods={props.methods}
            callbackURL={props.callbackURL}
            loginHint={props.loginHint}
          />
        </div>
      </div>
    </div>
  );
}
