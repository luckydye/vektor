import { readStored, writeStored } from "./clientStorage.ts";

export const ORGANIZATION_TOUR_KEY = "onboarding-document-organization";

export function hasSeenOrganizationTour(): boolean {
  if (typeof window === "undefined") return true;
  return readStored<boolean>(ORGANIZATION_TOUR_KEY) === true;
}

export function markOrganizationTourSeen(): void {
  writeStored(ORGANIZATION_TOUR_KEY, true);
}
