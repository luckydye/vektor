import type { ComponentProps } from "solid-js";
import { Consent } from "#components/Consent.tsx";

export type ConsentPageProps = ComponentProps<typeof Consent>;

export function ConsentPage(props: ConsentPageProps) {
  return (
    <div class="flex min-h-screen items-center justify-center bg-background px-8 py-16">
      <Consent {...props} />
    </div>
  );
}
