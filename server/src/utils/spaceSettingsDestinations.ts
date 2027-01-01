import { isNoAuthMode } from "#config";

const SPACE_SETTINGS_TABS = [
  {
    id: "general",
    label: "General",
    icon: "preferences",
    description: "Space profile, layout and document features.",
  },
  {
    id: "access",
    label: "Access",
    icon: "users",
    description: "Who can reach this space, and the links shared from it.",
  },
  {
    id: "integrations",
    label: "Integrations",
    icon: "extension",
    description: "Extensions and secrets available to workflows in this space.",
  },
  {
    id: "limits",
    label: "Limits",
    icon: "activity",
    description: "Usage and limits for storage, documents and AI.",
  },
  {
    id: "ai",
    label: "AI",
    icon: "thinking",
    description: "How agents work in this space, and where they can run.",
  },
  {
    id: "jobs",
    label: "Workflows",
    icon: "bolt",
    description: "Scheduled workflows and recent run history.",
  },
  {
    id: "archive",
    label: "Archive",
    icon: "archive",
    description: "Restore or permanently delete archived documents and bots.",
  },
] as const;

type SpaceSettingsTab = (typeof SPACE_SETTINGS_TABS)[number]["id"];

interface SpaceSettingsDestination {
  id: string;
  tab: SpaceSettingsTab;
  title: string;
  description: string;
  ownerOnly?: boolean;
  /** Means nothing in a local space, which has one user and no server behind it. */
  hostedOnly?: boolean;
  /** Only applies in a local (no-auth) space running on this machine. */
  localOnly?: boolean;
}

const SPACE_SETTINGS_DESTINATIONS: readonly SpaceSettingsDestination[] = [
  {
    id: "general",
    tab: "general",
    title: "Space Settings",
    description: "Name, description, logo and colour of the space",
  },
  {
    id: "layout",
    tab: "general",
    title: "Layout",
    description: "The space's home and what its sidebar shows",
  },
  {
    id: "features",
    tab: "general",
    title: "Features",
    description: "Which document types can be created",
  },
  {
    id: "access",
    tab: "access",
    title: "Members & Access",
    description: "Members, groups and tokens with access to the space",
    hostedOnly: true,
  },
  {
    id: "share-links",
    tab: "access",
    title: "Share Links",
    description: "Read-only links created for pages in the space",
    hostedOnly: true,
  },
  {
    id: "danger-zone",
    tab: "general",
    title: "Delete Space",
    description: "Danger zone",
  },
  {
    id: "extensions",
    tab: "integrations",
    title: "Extensions",
    description: "Install and manage extensions",
  },
  {
    id: "secrets",
    tab: "integrations",
    title: "Secrets",
    description: "Values workflows and extensions can read",
    ownerOnly: true,
  },
  {
    id: "limits",
    tab: "limits",
    title: "Usage & Limits",
    description: "Usage and limits for storage, documents and AI",
    ownerOnly: true,
  },
  {
    id: "local-agent",
    tab: "ai",
    title: "Local AI Agent",
    description:
      "Choose a local CLI agent (Antigravity, Claude Code, Codex, OpenCode) for this space",
    ownerOnly: true,
    localOnly: true,
  },
  {
    id: "ai-system-prompt",
    tab: "ai",
    title: "AI System Prompt",
    description: "Instructions added to every agent session in the space",
    ownerOnly: true,
  },
  {
    id: "runners",
    tab: "ai",
    title: "AI Runners",
    description: "Where jobs, workflows and agents run",
    ownerOnly: true,
  },
  {
    id: "jobs",
    tab: "jobs",
    title: "Scheduled Workflows",
    description: "Workflows that run on a schedule",
  },
  {
    id: "workflow-runs",
    tab: "jobs",
    title: "Workflow Runs",
    description: "The latest runs across all workflows",
  },
  {
    id: "archive",
    tab: "archive",
    title: "Archive",
    description: "Restore or delete archived documents and bots",
  },
  {
    id: "archived-bots",
    tab: "archive",
    title: "Archived Bots",
    description: "Restore archived bots, or delete them",
  },
];

export function spaceSettingsTabs() {
  return SPACE_SETTINGS_TABS.filter((tab) => tab.id !== "access" || !isNoAuthMode());
}

export function spaceSettingsDestinations(): SpaceSettingsDestination[] {
  return SPACE_SETTINGS_DESTINATIONS.filter(
    (destination) =>
      (!destination.hostedOnly || !isNoAuthMode()) &&
      (!destination.localOnly || isNoAuthMode()),
  );
}

export function resolveSpaceSettingsHash(hash: string): {
  tab: SpaceSettingsTab;
  section?: string;
} {
  const id = hash.replace(/^#/, "");
  const tab = spaceSettingsTabs().find((entry) => entry.id === id);
  if (tab) return { tab: tab.id };
  const destination = spaceSettingsDestinations().find((entry) => entry.id === id);
  if (!destination) return { tab: "general" };
  return destination.id === destination.tab
    ? { tab: destination.tab }
    : { tab: destination.tab, section: destination.id };
}
