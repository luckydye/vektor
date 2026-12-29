import { createEffect, createMemo, createSignal, For, Index, on, Show } from "solid-js";
import { appOfPrincipal, appPrincipal, SERVER_APPS } from "#acl/apps.ts";
import {
  Feature,
  highestPermission,
  isOwner,
  Permission,
  permissionLevel,
  ResourceType,
} from "#acl/permissions.ts";
import type {
  AccessToken,
  Category,
  DocumentWithProperties,
  PermissionEntry,
  SpaceInvitation,
  User,
} from "#api/client.ts";
import { api } from "#api/client.ts";
import { useExtensions } from "#composeables/useExtensions.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useSync } from "#composeables/useSync.ts";
import { useUserProfile } from "#composeables/useUserProfile.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import {
  roleBadgeClass,
  roleLabel,
  tokenRole,
  tokenStatus,
  tokenStatusClass,
} from "#utils/accessToken.ts";
import { formatAbsoluteDate, formatDate } from "#utils/dateFormat.ts";
import { Button } from "./Button.tsx";
import { FilterSelect, type FilterSelectOption } from "./FilterSelect.tsx";
import "./AvatarElement.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import type { CreatedPersonalToken } from "#composeables/usePersonalAccessTokens.ts";
import { useToast } from "#composeables/useToast.ts";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";

const CATEGORY_SCOPE_PREFIX = "category:";
const DOCUMENT_SCOPE_PREFIX = "document:";

interface MemberAccess {
  key: string;
  primaryPermission: PermissionEntry;
  grants: PermissionEntry[];
  spaceGrant?: PermissionEntry;
  categoryGrants: PermissionEntry[];
  highestRole: string;
}

type InviteeType = "user" | "group" | "token" | "app";

interface InviteRow {
  id: string;
  type: InviteeType;
  value: string;
  role: string;
  scope: string;
  includeChildren: boolean;
  expiresInDays: number | null;
}

function getHighestRole(grants: PermissionEntry[]): string {
  return (
    highestPermission(grants.map((grant) => grant.permission.permission)) ??
    Permission.VIEWER
  );
}

function getDocumentLabel(document: DocumentWithProperties): string {
  const title = document.properties?.title || document.properties?.name;
  return (Array.isArray(title) ? title[0] : title) || document.slug;
}

function isScopedGrant(grant: PermissionEntry): boolean {
  return ["document", "document_tree"].includes(grant.permission.resourceType ?? "");
}

function isSpaceGrant(grant: PermissionEntry): boolean {
  const { resourceType } = grant.permission;
  return !resourceType || resourceType === "space";
}

function tokenResourceLabel(resource: {
  resourceType: string;
  resourceId: string;
}): string {
  if (resource.resourceType === ResourceType.FEATURE) {
    return resource.resourceId === Feature.MANAGE_EXTENSIONS
      ? "Extensions (install/update)"
      : `Feature: ${resource.resourceId}`;
  }
  if (resource.resourceType === ResourceType.SPACE) return "Entire space";
  return `${resource.resourceType}: ${resource.resourceId}`;
}

export function SpaceMembers() {
  const t = useTranslation();
  const lang = useLocale();

  const { currentSpace, currentSpaceId } = useSpace();
  const user = useUserProfile();
  const { extensions } = useExtensions();
  const toast = useToast();

  const [permissions, setPermissions] = createSignal<PermissionEntry[]>([]);
  const [error, setError] = createSignal<string | null>(null);
  const [isLoading, setIsLoading] = createSignal(false);
  const [inviteRows, setInviteRows] = createSignal<InviteRow[]>([]);
  const [sendingInvites, setSendingInvites] = createSignal(false);
  const [inviteError, setInviteError] = createSignal<string | null>(null);
  const [updatingMember, setUpdatingMember] = createSignal<string | null>(null);
  const [removingMember, setRemovingMember] = createSignal<string | null>(null);
  const [revokingScopedGrants, setRevokingScopedGrants] = createSignal<string | null>(
    null,
  );
  const [usersMap, setUsersMap] = createSignal(new Map<string, User>());
  const [categories, setCategories] = createSignal<Category[]>([]);
  const [documents, setDocuments] = createSignal<DocumentWithProperties[]>([]);
  const [loadingUsers, setLoadingUsers] = createSignal(false);
  const [copiedUserId, setCopiedUserId] = createSignal<string | null>(null);
  const [expandedMembers, setExpandedMembers] = createSignal(new Set<string>());
  const [inviteSuggestions, setInviteSuggestions] = createSignal<User[]>([]);
  const [accessTokens, setAccessTokens] = createSignal<AccessToken[]>([]);
  const [createdToken, setCreatedToken] = createSignal<CreatedPersonalToken | null>(null);
  const [tokenCopied, setTokenCopied] = createSignal(false);
  const [invitations, setInvitations] = createSignal<SpaceInvitation[]>([]);
  const [canInvite, setCanInvite] = createSignal(false);
  const [busyInvitation, setBusyInvitation] = createSignal<string | null>(null);
  let nextInviteRowId = 0;

  async function fetchGrantedDocuments(
    spaceId: string,
    grants: PermissionEntry[],
  ): Promise<DocumentWithProperties[]> {
    const ids = new Set(
      grants
        .filter(isScopedGrant)
        .map((grant) => grant.permission.resourceId)
        .filter((id): id is string => !!id),
    );
    const found = await Promise.all(
      [...ids].map((id) => api.document.get(spaceId, id).catch(() => null)),
    );
    return found.filter((document): document is DocumentWithProperties => !!document);
  }

  async function fetchPermissions() {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;

    setIsLoading(true);
    setError(null);

    try {
      const [spaceResponse, categoryList, openInvitations] = await Promise.all([
        api.permissions.list(spaceId, "role", { allResources: true }),
        api.categories.get(spaceId),
        api.invitations.list(spaceId),
      ]);
      const grantedDocuments = await fetchGrantedDocuments(
        spaceId,
        spaceResponse.permissions || [],
      );

      setCategories(categoryList?.categories || []);
      setDocuments(grantedDocuments);
      setPermissions(spaceResponse.permissions || []);
      setInvitations(openInvitations.invitations);
      setCanInvite(openInvitations.available);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to fetch permissions");
      console.error("Failed to fetch permissions:", err);
    } finally {
      setIsLoading(false);
    }
  }

  /** They have no access before they accept, so it matters to know when no mail told them. */
  async function invite(spaceId: string, email: string, role: string) {
    const { emailStatus } = await api.invitations.create(spaceId, { email, role });
    if (emailStatus === "sent") {
      toast.success(t("Invitation sent to {email}").replace("{email}", () => email));
      return;
    }
    toast.error(
      t(
        "{email} is invited, but the mail could not be sent. They see the invitation when they sign in.",
      ).replace("{email}", () => email),
    );
  }

  async function changeInvitation(id: string, change: () => Promise<void>) {
    setBusyInvitation(id);
    try {
      await change();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("Failed to send invites"));
    } finally {
      await fetchPermissions();
      setBusyInvitation(null);
    }
  }

  async function fetchAccessTokens() {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    try {
      const response = await api.accessTokens.get(spaceId);
      setAccessTokens(response.tokens || []);
    } catch {
      setAccessTokens([]);
    }
  }

  async function handleRevokeToken(tokenId: string) {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    if (
      !(await confirmDialog(
        "Revoke this token? Anything using it stops working immediately.",
        { tone: "danger" },
      ))
    )
      return;
    setError(null);
    try {
      await api.accessTokens.revoke(spaceId, tokenId);
      await fetchAccessTokens();
    } catch {
      setError("Failed to revoke token");
    }
  }

  async function handleDeleteToken(tokenId: string) {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    if (!(await confirmDialog("Delete this token and its access?", { tone: "danger" })))
      return;
    setError(null);
    try {
      await api.accessTokens.delete(spaceId, tokenId);
      await Promise.all([fetchAccessTokens(), fetchPermissions()]);
    } catch {
      setError("Failed to delete token");
    }
  }

  async function handleCopyToken() {
    const value = createdToken()?.token;
    if (!value) return;
    await navigator.clipboard.writeText(value);
    setTokenCopied(true);
  }

  async function fetchUsers() {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    setLoadingUsers(true);
    try {
      const members = await api.spaceMembers.get(spaceId);

      const map = new Map<string, User>();
      for (const member of members) {
        if (member.user) map.set(member.user.id, member.user);
      }
      setUsersMap(map);
    } catch (err) {
      console.error("Failed to fetch users:", err);
    } finally {
      setLoadingUsers(false);
    }
  }

  async function fetchInviteSuggestions() {
    try {
      const suggestions = await api.users.inviteSuggestions();
      setInviteSuggestions(suggestions);
    } catch (err) {
      console.error("Failed to fetch invite suggestions:", err);
      setInviteSuggestions([]);
    }
  }

  createEffect(
    on(currentSpaceId, () => {
      void fetchPermissions();
      void fetchUsers();
      void fetchAccessTokens();
      void fetchInviteSuggestions();
      setInviteRows([]);
      setInviteError(null);
    }),
  );

  useSync(currentSpaceId, [realtimeTopics.acl], (topics) => {
    if (!topics.includes(realtimeTopics.acl)) return;
    void Promise.all([fetchPermissions(), fetchUsers()]);
  });

  const rolePermissions = createMemo(() =>
    permissions().filter((p) => p.type === "role"),
  );

  const existingMemberIds = createMemo(
    () =>
      new Set(
        rolePermissions()
          .map((perm) => perm.permission.userId)
          .filter((id): id is string => !!id),
      ),
  );

  function personOptions(row: InviteRow): FilterSelectOption[] {
    const members = existingMemberIds();
    const takenEmails = new Set(
      inviteRows()
        .filter((invite) => invite.id !== row.id && invite.type === "user")
        .map((invite) => invite.value.trim().toLowerCase()),
    );
    return inviteSuggestions()
      .filter((suggestion) => !members.has(suggestion.id))
      .filter((suggestion) => !takenEmails.has(suggestion.email.toLowerCase()))
      .map((suggestion) => ({
        value: suggestion.email,
        label: suggestion.name,
        description: suggestion.email,
        icon: () => (
          <vektor-avatar size="28" attr:user-id={suggestion.id} prop:user={suggestion} />
        ),
      }));
  }

  const appOptions = createMemo<FilterSelectOption[]>(() => {
    const enabled = new Set(
      extensions()
        .filter((extension) => extension.enabled)
        .map((extension) => extension.id),
    );
    const members = existingMemberIds();
    return SERVER_APPS.filter(
      (app) => enabled.has(app.id) && !members.has(appPrincipal(app.id)),
    ).map((app) => ({ value: app.id, label: app.label }));
  });

  function getMemberUser(perm: PermissionEntry): User | undefined {
    if (!perm.permission.userId) return undefined;
    return usersMap().get(perm.permission.userId);
  }

  function getMemberName(perm: PermissionEntry): string {
    if (perm.permission.userId) {
      const app = appOfPrincipal(perm.permission.userId);
      if (app) return app.label;
      const userData = getMemberUser(perm);
      return userData?.name || userData?.email || perm.permission.userId;
    }
    return perm.permission.groupId ?? "";
  }

  function getMemberEmail(perm: PermissionEntry): string {
    if (perm.permission.userId) return getMemberUser(perm)?.email || "";
    return "";
  }

  function getMemberType(perm: PermissionEntry): string {
    if (!perm.permission.userId) return "Group";
    return appOfPrincipal(perm.permission.userId) ? "App" : "User";
  }

  function roleOfUser(userId: string): string | undefined {
    return memberAccess().find((member) => member.key === `user:${userId}`)?.highestRole;
  }

  function tokenIssuerLabel(token: AccessToken): string {
    const issuerId = token.createdBy;
    if (!issuerId) return "Issuer unknown";

    const issuer = usersMap().get(issuerId);
    const name = issuer?.name || issuer?.email || issuerId;
    const issuerRole = roleOfUser(issuerId);
    const ceiling = tokenRole(token);

    if (issuerRole && permissionLevel(issuerRole) < permissionLevel(ceiling)) {
      return `Issued by ${name} · limited to ${issuerRole}`;
    }
    return `Issued by ${name}`;
  }

  const userIsOwner = createMemo(() => isOwner(currentSpace()?.userRole));

  function defaultScope() {
    return userIsOwner() ? "space" : "";
  }

  function createInviteRow(): InviteRow {
    return {
      id: `invite-${++nextInviteRowId}`,
      type: "user",
      value: "",
      role: Permission.VIEWER,
      scope: defaultScope(),
      includeChildren: false,
      expiresInDays: null,
    };
  }

  function updateInviteRow(id: string, update: Partial<InviteRow>) {
    setInviteRows((rows) =>
      rows.map((row) => (row.id === id ? { ...row, ...update } : row)),
    );
  }

  function addInviteRow() {
    setInviteRows((rows) => [...rows, createInviteRow()]);
  }

  function removeInviteRow(id: string) {
    setInviteRows((rows) => {
      if (rows.length === 1) return [];
      return rows.filter((row) => row.id !== id);
    });
  }

  function grantTarget(row: InviteRow) {
    const value = row.scope;
    if (value.startsWith(CATEGORY_SCOPE_PREFIX)) {
      return {
        resourceType: "category" as const,
        resourceId: value.slice(CATEGORY_SCOPE_PREFIX.length),
      };
    }
    if (value.startsWith(DOCUMENT_SCOPE_PREFIX)) {
      return {
        resourceType: row.includeChildren
          ? ("document_tree" as const)
          : ("document" as const),
        resourceId: value.slice(DOCUMENT_SCOPE_PREFIX.length),
      };
    }
    return {};
  }

  function tokenTarget(row: InviteRow, spaceId: string) {
    const target = grantTarget(row);
    return {
      resourceType:
        target.resourceType === "document_tree"
          ? "document"
          : (target.resourceType ?? "space"),
      resourceId: target.resourceId ?? spaceId,
    };
  }

  const memberAccess = createMemo<MemberAccess[]>(() => {
    const accessByMember = new Map<
      string,
      { key: string; primaryPermission: PermissionEntry; grants: PermissionEntry[] }
    >();

    for (const perm of rolePermissions()) {
      const memberId = perm.permission.userId || perm.permission.groupId;
      if (!memberId) continue;
      if (perm.permission.kind) continue;

      const key = `${perm.permission.userId ? "user" : "group"}:${memberId}`;
      const existing = accessByMember.get(key);
      if (existing) {
        existing.grants.push(perm);
        continue;
      }

      accessByMember.set(key, { key, primaryPermission: perm, grants: [perm] });
    }

    return [...accessByMember.values()]
      .map((member) => ({
        ...member,
        spaceGrant: member.grants.find(
          (grant) =>
            !grant.permission.resourceType || grant.permission.resourceType === "space",
        ),
        categoryGrants: member.grants.filter(
          (grant) => grant.permission.resourceType === "category",
        ),
        highestRole: getHighestRole(member.grants),
      }))
      .sort((a, b) =>
        getMemberName(a.primaryPermission).localeCompare(
          getMemberName(b.primaryPermission),
        ),
      );
  });

  const documentsById = createMemo(
    () => new Map(documents().map((document) => [document.id, document])),
  );

  const scopeOptions = createMemo<FilterSelectOption[]>(() => [
    ...(userIsOwner() ? [{ value: "space", label: t("Entire space") }] : []),
    ...categories().map((category) => ({
      value: `${CATEGORY_SCOPE_PREFIX}${category.id}`,
      label: category.name,
      group: t("Category"),
    })),
  ]);

  async function handleInviteRows(e: Event) {
    e.preventDefault();

    const spaceId = currentSpace()?.id;
    if (!spaceId) return;

    const rows = inviteRows().filter((row) => row.value.trim());
    if (rows.length === 0) {
      setInviteError(t("Add at least one person or group"));
      return;
    }

    if (
      rows.some(
        (row) => !row.scope && !(row.type === "token" && row.role === "extensions"),
      )
    ) {
      setInviteError(t("Select what to give access to"));
      return;
    }

    const tokenRows = rows.filter((row) => row.type === "token");
    if (tokenRows.length > 1) {
      setInviteError(t("Create one token at a time so its value can be copied safely"));
      return;
    }

    const emailCounts = new Map<string, number>();
    for (const row of rows) {
      if (row.type !== "user") continue;
      const email = row.value.trim().toLowerCase();
      emailCounts.set(email, (emailCounts.get(email) ?? 0) + 1);
    }
    if ([...emailCounts.values()].some((count) => count > 1)) {
      setInviteError(t("Each person can only be invited once"));
      return;
    }

    setSendingInvites(true);
    setInviteError(null);

    try {
      const tokenRow = tokenRows[0];
      const [, tokenResult] = await Promise.all([
        Promise.all(
          rows
            .filter((row) => row.type !== "token")
            .map((row) =>
              row.type === "user" && row.scope === "space" && canInvite()
                ? invite(spaceId, row.value.trim(), row.role)
                : api.permissions.grant(spaceId, {
                    type: "role",
                    roleOrFeature: row.role,
                    ...(row.type === "group"
                      ? { groupId: row.value.trim() }
                      : row.type === "app"
                        ? { userId: appPrincipal(row.value) }
                        : { email: row.value.trim() }),
                    ...grantTarget(row),
                  }),
            ),
        ),
        tokenRow
          ? api.accessTokens.create(spaceId, {
              name: tokenRow.value.trim(),
              permission: tokenRow.role,
              ...(tokenRow.role === "extensions" ? {} : tokenTarget(tokenRow, spaceId)),
              ...(tokenRow.expiresInDays
                ? { expiresInDays: tokenRow.expiresInDays }
                : {}),
            })
          : Promise.resolve(null),
      ]);

      setInviteRows([]);
      if (tokenResult) {
        setCreatedToken({ token: tokenResult.token, spaceId });
        setTokenCopied(false);
      }
      await Promise.all([fetchPermissions(), fetchUsers(), fetchAccessTokens()]);
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : t("Failed to send invites"));
      console.error("Failed to send invites:", err);
    } finally {
      setSendingInvites(false);
    }
  }

  async function handleRoleChange(perm: PermissionEntry, newRole: string) {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;

    setUpdatingMember(perm.permission.userId || perm.permission.groupId || null);

    try {
      const isGroup = !!perm.permission.groupId;
      await api.permissions.grant(spaceId, {
        type: "role",
        roleOrFeature: newRole,
        ...(isGroup
          ? { groupId: perm.permission.groupId }
          : { userId: perm.permission.userId }),
        ...(perm.permission.resourceType && perm.permission.resourceType !== "space"
          ? {
              resourceType: perm.permission.resourceType,
              resourceId: perm.permission.resourceId,
            }
          : {}),
      });
      await fetchPermissions();
    } catch (err) {
      useToast().error(err instanceof Error ? err.message : "Failed to update role");
    } finally {
      setUpdatingMember(null);
    }
  }

  async function handleRemoveMember(perm: PermissionEntry) {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;

    const memberId = perm.permission.userId || perm.permission.groupId;
    const memberType = perm.permission.userId ? "user" : "group";

    if (
      !(await confirmDialog(`Are you sure you want to remove this ${memberType}?`, {
        tone: "danger",
      }))
    )
      return;

    setRemovingMember(memberId ?? null);

    try {
      await revokeGrant(spaceId, perm);
      await fetchPermissions();
    } catch (err) {
      useToast().error(err instanceof Error ? err.message : "Failed to remove member");
    } finally {
      setRemovingMember(null);
    }
  }

  function revokeGrant(spaceId: string, perm: PermissionEntry) {
    const { userId, groupId } = perm.permission;
    return api.permissions.revoke(spaceId, {
      type: "role",
      roleOrFeature: perm.permission.permission,
      ...(groupId ? { groupId } : { userId }),
      ...(perm.permission.resourceType && perm.permission.resourceType !== "space"
        ? {
            resourceType: perm.permission.resourceType,
            resourceId: perm.permission.resourceId,
          }
        : {}),
    });
  }

  async function handleRevokeScopedGrants(member: MemberAccess) {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;

    const grants = getScopedGrants(member).filter(canRemoveMember);
    if (
      !(await confirmDialog(
        `Revoke all ${grants.length} scoped grant${grants.length === 1 ? "" : "s"}?`,
        { tone: "danger" },
      ))
    )
      return;

    setRevokingScopedGrants(member.key);
    try {
      for (const grant of grants) await revokeGrant(spaceId, grant);
    } catch (err) {
      useToast().error(err instanceof Error ? err.message : "Failed to revoke grants");
    } finally {
      await fetchPermissions();
      setRevokingScopedGrants(null);
    }
  }

  function getAccessSummary(member: MemberAccess): string {
    if (member.spaceGrant) return "Entire space";
    if (member.categoryGrants.length > 0) {
      const count = member.categoryGrants.length;
      return `${count} categor${count === 1 ? "y" : "ies"}`;
    }
    const count = member.grants.filter(isScopedGrant).length;
    if (count > 0) return `${count} page${count === 1 ? "" : "s"}`;
    return `${member.grants.length} resource${member.grants.length === 1 ? "" : "s"}`;
  }

  function getAccessDetail(member: MemberAccess): string {
    if (member.spaceGrant && member.categoryGrants.length > 0) {
      return `Plus ${member.categoryGrants.length} category override${member.categoryGrants.length === 1 ? "" : "s"}`;
    }
    if (member.spaceGrant) return "Space-wide access";
    if (member.categoryGrants.length > 0) return "Category-scoped access";
    if (member.grants.some(isScopedGrant)) return "Document-scoped access";
    return "Resource-scoped access";
  }

  function hasMixedRoles(member: MemberAccess): boolean {
    return new Set(member.grants.map((grant) => grant.permission.permission)).size > 1;
  }

  function toggleMemberDetails(memberKey: string) {
    const next = new Set(expandedMembers());
    if (next.has(memberKey)) next.delete(memberKey);
    else next.add(memberKey);
    setExpandedMembers(next);
  }

  function currentUserSpacePermission() {
    const me = user();
    if (!me) return undefined;
    return permissions().find(
      (p) =>
        p.type === "role" &&
        p.permission.userId === me.id &&
        p.permission.resourceType === "space",
    );
  }

  function canEditMember(userId: string | undefined): boolean {
    const me = user();
    if (!me || !currentSpace()) return false;
    if (me.id === userId) return false;

    const currentUserPerm = currentUserSpacePermission();
    if (!currentUserPerm) return false;

    return isOwner(currentUserPerm.permission.permission);
  }

  function canRemoveMember(perm: PermissionEntry): boolean {
    const me = user();
    const space = currentSpace();
    if (!me || !space) return false;

    const memberId = perm.permission.userId;

    if (memberId === me.id) return false;

    if (isOwner(perm.permission.permission) && space.createdBy === memberId) {
      return false;
    }

    if (space.createdBy === me.id) return true;

    const currentUserPerm = currentUserSpacePermission();
    if (!currentUserPerm) return false;

    const currentUserRole = currentUserPerm.permission.permission;
    return (
      isOwner(currentUserRole) &&
      permissionLevel(currentUserRole) > permissionLevel(perm.permission.permission)
    );
  }

  function getResourceLabel(perm: PermissionEntry): string {
    const { resourceType, resourceId } = perm.permission;
    if (!resourceType || resourceType === "space") return "Entire space";
    if (resourceType === "category") {
      const category = categories().find((c) => c.id === resourceId);
      return category ? `Category: ${category.name}` : "Category";
    }
    if (resourceType === "document") {
      const document = documentsById().get(resourceId ?? "");
      return `Document: ${document ? getDocumentLabel(document) : resourceId}`;
    }
    if (resourceType === "document_tree") {
      const document = documentsById().get(resourceId ?? "");
      return `Document tree: ${document ? getDocumentLabel(document) : resourceId}`;
    }
    return `${resourceType}: ${resourceId}`;
  }

  async function copyMemberId(memberId: string) {
    try {
      await navigator.clipboard.writeText(memberId);
      setCopiedUserId(memberId);
      setTimeout(() => setCopiedUserId(null), 2000);
    } catch (err) {
      console.error("Failed to copy ID:", err);
    }
  }

  function getScopedGrants(member: MemberAccess): PermissionEntry[] {
    return member.grants.filter((grant) => grant !== member.spaceGrant);
  }

  function MemberGrantRow(props: { grant: PermissionEntry }) {
    const grantMemberId = () =>
      props.grant.permission.userId || props.grant.permission.groupId;

    return (
      <div class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-2.5 pr-4 pl-6 sm:pl-10">
        <div class="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
          <span class="truncate font-medium text-ink">
            {getResourceLabel(props.grant)}
          </span>
          <span class="shrink-0 text-ink-subtle text-ui-sm">
            Added{" "}
            {props.grant.permission.createdAt
              ? formatDate(props.grant.permission.createdAt, lang)
              : "—"}
          </span>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <Show
            when={canEditMember(props.grant.permission.userId)}
            fallback={
              <span
                class={`inline-flex items-center rounded-full px-2 py-0.5 font-medium text-ui-sm ${roleBadgeClass(props.grant.permission.permission)}`}
              >
                {props.grant.permission.permission}
              </span>
            }
          >
            <select
              value={props.grant.permission.permission}
              disabled={updatingMember() === grantMemberId()}
              class="focus-ring h-8 rounded-control border border-line bg-background px-2 text-ui-sm"
              onChange={(event) =>
                void handleRoleChange(props.grant, event.currentTarget.value)
              }
            >
              <option value={Permission.VIEWER}>Viewer</option>
              <option value={Permission.EDITOR}>Editor</option>
              <Show when={isSpaceGrant(props.grant)}>
                <option value={Permission.OWNER}>Owner</option>
              </Show>
            </select>
          </Show>
          <Show when={canRemoveMember(props.grant)}>
            <button
              type="button"
              disabled={removingMember() === grantMemberId()}
              class="button-link button-link-danger px-2 py-1 text-ui-sm disabled:cursor-not-allowed"
              onClick={() => void handleRemoveMember(props.grant)}
            >
              {removingMember() === grantMemberId() ? "Removing..." : "Remove"}
            </button>
          </Show>
        </div>
      </div>
    );
  }

  return (
    <>
      <div class="flex flex-col gap-6">
        {}

        <Show when={createdToken()}>
          {(created) => (
            <div class="rounded-control border border-success-line bg-success-soft p-3">
              <p class="mb-2 font-medium text-green-800 text-ui-sm">
                Token created — copy it now, it won't be shown again.
              </p>
              <div class="flex items-center gap-2">
                <code class="flex-1 select-all break-all rounded-sm border border-success-line bg-background px-2 py-1.5 font-mono text-ui-sm">
                  {created().token}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyToken()}
                  class="shrink-0 rounded-sm border border border-success-line bg-success-soft text-success-text text-ui-sm hover:bg-success-line/50"
                >
                  {tokenCopied() ? "Copied!" : "Copy"}
                </button>
              </div>
              <p class="mt-2 text-green-800 text-ui-sm">
                {t("Space ID, which callers name along with the token:")}{" "}
                <code class="select-all font-mono">{created().spaceId}</code>
              </p>
              <button
                type="button"
                onClick={() => {
                  setCreatedToken(null);
                  setTokenCopied(false);
                }}
                class="button-link text-success-text text-ui-sm"
              >
                Dismiss
              </button>
            </div>
          )}
        </Show>

        <Show when={isLoading() || loadingUsers()}>
          <div class="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
            <For each={[0, 1, 2]}>
              {() => (
                <div class="flex items-center justify-between gap-4 px-4 py-3">
                  <div class="flex min-w-0 flex-1 items-center gap-3">
                    <div class="h-7 w-7 shrink-0 animate-pulse rounded-full bg-skeleton" />
                    <div class="space-y-1.5">
                      <div class="h-3.5 w-32 animate-pulse rounded bg-skeleton" />
                      <div class="h-3 w-48 animate-pulse rounded bg-skeleton" />
                    </div>
                  </div>
                  <div class="flex shrink-0 items-center gap-3">
                    <div class="h-5 w-14 animate-pulse rounded-pill bg-skeleton" />
                    <div class="h-3 w-12 animate-pulse rounded bg-skeleton" />
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>

        <Show when={error()}>
          <div class="rounded-control border border-danger-line bg-danger-soft p-4">
            <p class="text-danger-text text-ui-lg">{error()}</p>
          </div>
        </Show>

        <form onSubmit={(event) => void handleInviteRows(event)} class="order-1">
          <Show
            when={inviteRows().length > 0}
            fallback={
              <div class="flex items-center">
                <Button
                  variant="secondary"
                  size="small"
                  icon="add"
                  text={t("Add access")}
                  onClick={addInviteRow}
                />
              </div>
            }
          >
            <div class="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface-sunken/40">
              <Index each={inviteRows()}>
                {(row) => {
                  const typeOptions = (): FilterSelectOption[] => [
                    { value: "user", label: t("Person") },
                    ...(userIsOwner()
                      ? [
                          { value: "group", label: t("Group") },
                          { value: "token", label: t("Token") },
                          { value: "app", label: t("App") },
                        ]
                      : []),
                  ];

                  const roleOptions = (): FilterSelectOption[] =>
                    row().type === "token"
                      ? [
                          { value: Permission.VIEWER, label: roleLabel("viewer", lang) },
                          { value: Permission.EDITOR, label: roleLabel("editor", lang) },
                          { value: "extensions", label: t("Extensions") },
                        ]
                      : [
                          { value: Permission.VIEWER, label: roleLabel("viewer", lang) },
                          { value: Permission.EDITOR, label: roleLabel("editor", lang) },
                          ...(row().scope === "space"
                            ? [
                                {
                                  value: Permission.OWNER,
                                  label: roleLabel("owner", lang),
                                },
                              ]
                            : []),
                        ];

                  const documentTreeOptions = (): FilterSelectOption[] => [
                    { value: "single", label: t("This document") },
                    { value: "tree", label: t("This document and child documents") },
                  ];

                  const expiryOptions = (): FilterSelectOption[] => [
                    { value: "", label: t("Never") },
                    { value: "7", label: t("7 days") },
                    { value: "30", label: t("30 days") },
                    { value: "90", label: t("90 days") },
                  ];

                  return (
                    <div class="space-y-2.5 p-4">
                      <div class="flex items-center gap-2">
                        <FilterSelect
                          ariaLabel={t("Type")}
                          class="h-9 w-28 shrink-0 bg-surface"
                          value={row().type}
                          disabled={!userIsOwner()}
                          options={typeOptions()}
                          onChange={(value) => {
                            const type = value as InviteeType;
                            updateInviteRow(row().id, {
                              type,
                              value: "",
                              role:
                                type === "token" ? Permission.EDITOR : Permission.VIEWER,
                              scope: type === "token" ? "space" : row().scope,
                              includeChildren: false,
                            });
                          }}
                        />

                        <div class="min-w-0 flex-1">
                          <Show
                            when={row().type === "app"}
                            fallback={
                              <Show
                                when={row().type === "user"}
                                fallback={
                                  <input
                                    value={row().value}
                                    onInput={(event) =>
                                      updateInviteRow(row().id, {
                                        value: event.currentTarget.value,
                                      })
                                    }
                                    type="text"
                                    autocomplete="off"
                                    placeholder={
                                      row().type === "group"
                                        ? t("e.g., admins, developers")
                                        : t("e.g., CI deploy token")
                                    }
                                    aria-label={t("Member")}
                                    class="form-control h-9 bg-surface py-0 text-ui"
                                  />
                                }
                              >
                                <FilterSelect
                                  id={`member-person-${row().id}`}
                                  class="h-9 bg-surface"
                                  value={row().value}
                                  options={personOptions(row())}
                                  placeholder={t("person@example.com")}
                                  filterPlaceholder={t("Search people or type an email…")}
                                  fallbackIcon={() => (
                                    <Icon class="h-4 w-4 text-ink-subtle" name="people" />
                                  )}
                                  customValue={(query) =>
                                    query.includes("@")
                                      ? {
                                          value: query,
                                          label: t("Invite {email}").replace(
                                            "{email}",
                                            query,
                                          ),
                                        }
                                      : null
                                  }
                                  onChange={(value) =>
                                    updateInviteRow(row().id, { value })
                                  }
                                />
                              </Show>
                            }
                          >
                            <FilterSelect
                              id={`member-app-${row().id}`}
                              class="h-9 bg-surface"
                              value={row().value}
                              options={appOptions()}
                              placeholder={t("Choose an app")}
                              fallbackIcon={() => (
                                <Icon class="h-4 w-4 text-ink-subtle" name="extension" />
                              )}
                              onChange={(value) => updateInviteRow(row().id, { value })}
                            />
                          </Show>
                        </div>

                        <IconButton
                          icon="cancel"
                          label={t("Remove")}
                          class="h-8 w-8 shrink-0"
                          onClick={() => removeInviteRow(row().id)}
                        />
                      </div>

                      <div
                        class="grid grid-cols-1 gap-2 sm:pr-10"
                        classList={{
                          "sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]":
                            row().type !== "token",
                          "sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,0.9fr)]":
                            row().type === "token",
                        }}
                      >
                        <div class="flex min-w-0 flex-col gap-2">
                          <Show
                            when={
                              !(row().type === "token" && row().role === "extensions")
                            }
                            fallback={
                              <div class="flex h-9 items-center rounded-control border border-line bg-surface px-3 text-ink-subtle text-ui">
                                {t("Extensions (install/update)")}
                              </div>
                            }
                          >
                            <FilterSelect
                              id={`member-scope-${row().id}`}
                              class="h-9 bg-surface"
                              value={row().scope}
                              options={scopeOptions()}
                              placeholder={t("Select access")}
                              filterPlaceholder={t("Search pages and categories…")}
                              onChange={(value) =>
                                updateInviteRow(row().id, {
                                  scope: value,
                                  includeChildren: false,
                                  role:
                                    value === "space" || row().role !== Permission.OWNER
                                      ? row().role
                                      : Permission.VIEWER,
                                })
                              }
                            />
                          </Show>
                          <Show
                            when={
                              row().type !== "token" &&
                              row().scope.startsWith(DOCUMENT_SCOPE_PREFIX)
                            }
                          >
                            <FilterSelect
                              ariaLabel={t("Documents")}
                              class="h-9 bg-surface"
                              value={row().includeChildren ? "tree" : "single"}
                              options={documentTreeOptions()}
                              onChange={(value) =>
                                updateInviteRow(row().id, {
                                  includeChildren: value === "tree",
                                })
                              }
                            />
                          </Show>
                        </div>

                        <FilterSelect
                          ariaLabel={t("Role")}
                          class="h-9 bg-surface"
                          value={row().role}
                          options={roleOptions()}
                          onChange={(value) => updateInviteRow(row().id, { role: value })}
                        />

                        <Show when={row().type === "token"}>
                          <FilterSelect
                            ariaLabel={t("Expires in")}
                            class="h-9 bg-surface"
                            value={String(row().expiresInDays ?? "")}
                            options={expiryOptions()}
                            fallbackIcon={() => (
                              <Icon class="h-4 w-4 text-ink-subtle" name="date" />
                            )}
                            onChange={(value) =>
                              updateInviteRow(row().id, {
                                expiresInDays: value ? Number(value) : null,
                              })
                            }
                          />
                        </Show>
                      </div>
                    </div>
                  );
                }}
              </Index>

              <div class="flex flex-wrap items-center justify-between gap-3 bg-surface/60 px-4 py-3">
                <button
                  type="button"
                  onClick={addInviteRow}
                  class="button-link button-link-muted flex items-center gap-1.5 font-medium text-ui-sm"
                >
                  <Icon class="h-4 w-4" name="add" />
                  {t("Add another")}
                </button>
                <div class="flex items-center gap-3">
                  <Show when={inviteError()}>
                    <p class="text-danger-text text-ui-sm">{inviteError()}</p>
                  </Show>
                  <Button
                    type="submit"
                    text={sendingInvites() ? t("Saving…") : t("Save access")}
                    disabled={sendingInvites()}
                  />
                </div>
              </div>
            </div>
          </Show>
        </form>

        <Show
          when={
            !isLoading() &&
            !loadingUsers() &&
            (memberAccess().length > 0 ||
              invitations().length > 0 ||
              accessTokens().length > 0)
          }
        >
          <div class="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
            <For each={memberAccess()}>
              {(member) => {
                const isExpanded = () => expandedMembers().has(member.key);
                const memberType = () => getMemberType(member.primaryPermission);
                const subtitle = () =>
                  [
                    getMemberEmail(member.primaryPermission),
                    memberType() !== "User" ? memberType() : null,
                    getAccessSummary(member),
                  ]
                    .filter(Boolean)
                    .join(" · ");

                return (
                  <div>
                    <div
                      class="group/row flex items-center justify-between gap-4 px-4 py-3 transition-colors"
                      classList={{
                        "bg-surface-sunken/60": isExpanded(),
                        "hover:bg-surface-hover": !isExpanded(),
                      }}
                    >
                      <div class="flex min-w-0 flex-1 items-center gap-3">
                        <Show
                          when={member.primaryPermission.permission.userId}
                          fallback={
                            <div class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-sunken text-ink-subtle">
                              <Icon class="h-4 w-4" name="users" />
                            </div>
                          }
                        >
                          {(userId) => (
                            <Show
                              when={!appOfPrincipal(userId())}
                              fallback={
                                <div class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-sunken text-ink-subtle">
                                  <Icon class="h-4 w-4" name="extension" />
                                </div>
                              }
                            >
                              <vektor-avatar
                                size="28"
                                attr:user-id={userId()}
                                prop:user={getMemberUser(member.primaryPermission)}
                              />
                            </Show>
                          )}
                        </Show>
                        <div class="min-w-0 flex-1">
                          <div class="flex items-center gap-1.5">
                            <span
                              class="truncate font-medium text-ink text-ui"
                              title={getMemberName(member.primaryPermission)}
                            >
                              {getMemberName(member.primaryPermission)}
                            </span>
                            <Show when={member.primaryPermission.permission.userId}>
                              {(userId) => (
                                <button
                                  type="button"
                                  title={
                                    copiedUserId() === userId() ? "Copied!" : "Copy ID"
                                  }
                                  class="shrink-0 p-0.5 text-ink-subtle opacity-0 transition-opacity hover:text-ink focus-visible:opacity-100 group-hover/row:opacity-100 max-md:opacity-100"
                                  classList={{
                                    "opacity-100": copiedUserId() === userId(),
                                  }}
                                  onClick={() => void copyMemberId(userId())}
                                >
                                  <Show
                                    when={copiedUserId() === userId()}
                                    fallback={<Icon class="h-3.5 w-3.5" name="copy" />}
                                  >
                                    <Icon
                                      class="h-3.5 w-3.5 text-success"
                                      name="confirmation"
                                    />
                                  </Show>
                                </button>
                              )}
                            </Show>
                          </div>
                          <p
                            class="mt-0.5 truncate text-ink-subtle text-ui-sm"
                            title={getAccessDetail(member)}
                          >
                            {subtitle()}
                          </p>
                        </div>
                      </div>

                      <div class="flex shrink-0 items-center gap-3">
                        <span
                          class={`inline-flex items-center rounded-pill px-2 py-0.5 font-medium text-ui-xs ${roleBadgeClass(member.highestRole)}`}
                        >
                          {hasMixedRoles(member)
                            ? "Mixed roles"
                            : roleLabel(member.highestRole, lang)}
                        </span>
                        <button
                          type="button"
                          class="button-link button-link-muted text-ui-sm"
                          aria-expanded={isExpanded()}
                          onClick={() => toggleMemberDetails(member.key)}
                        >
                          {isExpanded()
                            ? "Hide access"
                            : `${member.grants.length} grant${member.grants.length === 1 ? "" : "s"}`}
                        </button>
                      </div>
                    </div>

                    <Show when={isExpanded()}>
                      <div class="border-line border-t bg-surface-sunken/50">
                        <Show when={member.spaceGrant}>
                          {(spaceGrant) => <MemberGrantRow grant={spaceGrant()} />}
                        </Show>
                        <Show when={getScopedGrants(member).length > 0}>
                          <details
                            open={!member.spaceGrant}
                            class="group border-line border-t"
                          >
                            <summary class="flex cursor-pointer list-none items-center justify-between gap-3 bg-surface-sunken/50 py-2 pr-4 pl-6 text-ui-sm hover:bg-surface-hover sm:pl-10">
                              <span class="flex items-center gap-2 font-medium text-ink-muted">
                                <span
                                  aria-hidden="true"
                                  class="text-ink-subtle transition-transform group-open:rotate-90"
                                >
                                  ›
                                </span>
                                {member.spaceGrant ? "Scoped overrides" : "Scoped access"}
                              </span>
                              <span class="flex items-center gap-2">
                                <Show
                                  when={getScopedGrants(member).some(canRemoveMember)}
                                >
                                  <button
                                    type="button"
                                    disabled={revokingScopedGrants() === member.key}
                                    class="button-link button-link-danger px-2 py-0.5 text-ui-xs disabled:cursor-not-allowed"
                                    onClick={(event) => {
                                      event.preventDefault();
                                      void handleRevokeScopedGrants(member);
                                    }}
                                  >
                                    {revokingScopedGrants() === member.key
                                      ? "Revoking..."
                                      : "Revoke all"}
                                  </button>
                                </Show>
                                <span class="rounded-pill bg-surface-sunken px-2 py-0.5 text-ink-muted text-ui-xs group-hover:bg-surface">
                                  {getScopedGrants(member).length} grant
                                  {getScopedGrants(member).length === 1 ? "" : "s"}
                                </span>
                              </span>
                            </summary>
                            <div class="divide-y divide-line border-line border-t">
                              <For each={getScopedGrants(member)}>
                                {(grant) => <MemberGrantRow grant={grant} />}
                              </For>
                            </div>
                          </details>
                        </Show>
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>

            <For each={invitations()}>
              {(invitation) => (
                <div class="flex items-center justify-between gap-4 px-4 py-3 transition-colors hover:bg-surface-hover">
                  <div class="flex min-w-0 flex-1 items-center gap-3">
                    <div class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-line-strong border-dashed text-ink-subtle">
                      <Icon class="h-4 w-4" name="people" />
                    </div>
                    <div class="min-w-0 flex-1">
                      <div class="flex flex-wrap items-center gap-2">
                        <span
                          class="truncate font-medium text-ink text-ui"
                          title={invitation.email}
                        >
                          {invitation.email}
                        </span>
                        <span class="inline-flex shrink-0 items-center rounded-pill bg-warning-soft px-2 py-0.5 font-medium text-ui-xs text-warning-text">
                          {t("Pending")}
                        </span>
                      </div>
                      <p class="mt-0.5 truncate text-ink-subtle text-ui-sm">
                        {t("Invited {date}").replace("{date}", () =>
                          formatDate(invitation.createdAt, lang),
                        )}
                      </p>
                    </div>
                  </div>
                  <div class="flex shrink-0 items-center gap-3">
                    <span
                      class={`inline-flex items-center rounded-pill px-2 py-0.5 font-medium text-ui-xs ${roleBadgeClass(invitation.permission)}`}
                    >
                      {roleLabel(invitation.permission, lang)}
                    </span>
                    <button
                      type="button"
                      disabled={busyInvitation() === invitation.id}
                      onClick={() => {
                        const spaceId = currentSpace()?.id;
                        if (!spaceId) return;
                        void changeInvitation(invitation.id, () =>
                          invite(spaceId, invitation.email, invitation.permission),
                        );
                      }}
                      class="button-link button-link-muted text-ui-sm"
                    >
                      {t("Resend")}
                    </button>
                    <button
                      type="button"
                      disabled={busyInvitation() === invitation.id}
                      onClick={() => {
                        const spaceId = currentSpace()?.id;
                        if (!spaceId) return;
                        void changeInvitation(invitation.id, () =>
                          api.invitations.remove(spaceId, invitation.id),
                        );
                      }}
                      class="button-link button-link-danger text-ui-sm"
                    >
                      {t("Withdraw")}
                    </button>
                  </div>
                </div>
              )}
            </For>

            <For each={accessTokens()}>
              {(token) => {
                const status = () => tokenStatus(token);
                const inactive = () => status() !== "Active";
                const scopeSummary = () =>
                  token.resources?.length
                    ? token.resources.map(tokenResourceLabel).join(", ")
                    : "No access";
                const subtitle = () =>
                  [
                    scopeSummary(),
                    tokenIssuerLabel(token),
                    token.lastUsedAt
                      ? `Last used ${formatAbsoluteDate(token.lastUsedAt, lang)}`
                      : "Never used",
                    token.expiresAt
                      ? `Expires ${formatAbsoluteDate(token.expiresAt, lang)}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ");

                return (
                  <div class="flex items-center justify-between gap-4 px-4 py-3 transition-colors hover:bg-surface-hover">
                    <div
                      class="flex min-w-0 flex-1 items-center gap-3"
                      classList={{ "opacity-60": inactive() }}
                    >
                      <div class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-sunken text-ink-subtle">
                        <Icon class="h-4 w-4" name="lock-element" />
                      </div>
                      <div class="min-w-0 flex-1">
                        <div class="flex flex-wrap items-center gap-2">
                          <span class="min-w-0 truncate font-medium text-ink text-ui">
                            {token.name}
                          </span>
                          <Show when={inactive()}>
                            <span
                              class={`shrink-0 rounded-pill px-2 py-0.5 font-medium text-ui-xs ${tokenStatusClass(status())}`}
                            >
                              {status()}
                            </span>
                          </Show>
                        </div>
                        <p
                          class="mt-0.5 truncate text-ink-subtle text-ui-sm"
                          title={subtitle()}
                        >
                          {subtitle()}
                        </p>
                      </div>
                    </div>

                    <div class="flex shrink-0 items-center gap-3">
                      <span
                        class={`inline-flex items-center rounded-pill px-2 py-0.5 font-medium text-ui-xs ${roleBadgeClass(tokenRole(token))}`}
                      >
                        {roleLabel(tokenRole(token), lang)}
                      </span>
                      <Show when={userIsOwner()}>
                        <Show when={!token.revokedAt}>
                          <button
                            type="button"
                            onClick={() => void handleRevokeToken(token.id)}
                            class="button-link button-link-danger text-ui-sm"
                          >
                            Revoke
                          </button>
                        </Show>
                        <button
                          type="button"
                          onClick={() => void handleDeleteToken(token.id)}
                          class="button-link button-link-muted text-ui-sm"
                        >
                          Delete
                        </button>
                      </Show>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>

        <Show
          when={
            !isLoading() &&
            !loadingUsers() &&
            memberAccess().length === 0 &&
            invitations().length === 0 &&
            accessTokens().length === 0 &&
            inviteRows().length === 0
          }
        >
          <div class="order-2 py-8 text-center">
            <Icon class="mx-auto h-10 w-10 text-ink-subtle" name="users-group" />
            <p class="mt-3 text-ink-subtle text-ui-sm">
              No members yet. Send an invite to get started.
            </p>
          </div>
        </Show>
      </div>
    </>
  );
}
