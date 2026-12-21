export interface AclEntry {
  resourceType: string;
  resourceId: string;
  userId: string | null;
  groupId: string | null;
  permission: string;
  createdAt: Date;
  updatedAt: Date;
  name: string | null;
  secret: string | null;
  kind: string | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdBy: string | null;
  revokedAt: Date | null;
}

export type AccessToken = AclEntry & { secret: string; createdBy: string };
