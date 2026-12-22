import { createEffect, createSignal } from "solid-js";
import { canEdit } from "#acl/permissions.ts";
import { hasSeenOrganizationTour, markOrganizationTourSeen } from "#utils/onboarding.ts";
import { useDocuments } from "./useDocuments.ts";
import { useSpace } from "./useSpace.ts";

const WORTH_ORGANIZING = 3;

/** Offers the tour when the space opens with enough documents to organize, never in the middle of work. */
export function useOrganizationTour() {
  const { currentSpace } = useSpace();
  const { documents, isLoading } = useDocuments();
  const [isShown, setIsShown] = createSignal(false);

  let decided = false;
  createEffect(() => {
    const role = currentSpace()?.userRole;
    if (decided || !role || isLoading()) return;
    decided = true;
    setIsShown(
      canEdit(role) &&
        documents().length >= WORTH_ORGANIZING &&
        !hasSeenOrganizationTour(),
    );
  });

  return {
    isShown,
    dismiss() {
      markOrganizationTourSeen();
      setIsShown(false);
    },
  };
}
