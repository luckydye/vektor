import type { ComponentProps } from "solid-js";
import { IssuerLogin } from "#components/IssuerLogin.tsx";

export type IssuerLoginPageProps = ComponentProps<typeof IssuerLogin>;

export function IssuerLoginPage(props: IssuerLoginPageProps) {
  return (
    <div class="flex min-h-screen items-center justify-center px-8 py-16">
      <IssuerLogin {...props} />
    </div>
  );
}
