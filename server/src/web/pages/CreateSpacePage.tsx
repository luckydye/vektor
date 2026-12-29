import type { ComponentProps } from "solid-js";
import { CreateSpaceApp } from "#components/CreateSpaceApp.tsx";

export type CreateSpacePageProps = ComponentProps<typeof CreateSpaceApp>;

export function CreateSpacePage(props: CreateSpacePageProps) {
  return <CreateSpaceApp {...props} />;
}
