import type { Services } from "#services/services.ts";

export interface SpaceWork {
  name: string;
  run(services: Services, spaceId: string, now: Date): Promise<void>;
  nextAt(services: Services, spaceId: string, now: Date): Promise<Date | null>;
}
