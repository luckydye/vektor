import type { ChatMessage } from "@vektorapp/agent";
import { getRecipe } from "#agent/recipes/recipes.ts";
import systemPromptRaw from "./system-prompt.txt" with { type: "text" };

function describeNow(timeZone: string): string {
  const now = new Date();
  const weekday = now.toLocaleDateString("en-US", { weekday: "long", timeZone });
  const date = now.toLocaleDateString("en-CA", { timeZone });
  const time = now.toLocaleTimeString("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
  });
  const offset = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
  })
    .formatToParts(now)
    .find((part) => part.type === "timeZoneName")?.value;
  return `It is ${weekday}, ${date} ${time} in the user's time zone ${timeZone} (${offset}), epoch ms ${now.getTime()}; give times in it.`;
}

export type SpaceDatabase = { id: string; title: string };

export function buildCoreAgentSystemPrompt(
  integrationInstructions: string[],
  databases: SpaceDatabase[],
  userProfile?: string,
) {
  const integrationLines =
    integrationInstructions.length > 0
      ? `\n## Integrations\n${integrationInstructions.map((line) => `- ${line}\n`).join("")}`
      : "";
  const databaseLines =
    databases.length > 0
      ? `\n## Databases in this space\n${databases.map((db) => `- ${db.title} (\`${db.id}\`)\n`).join("")}`
      : "";
  return `${systemPromptRaw}${integrationLines}${databaseLines}${userProfile ? `\n\n## User Profile\n${userProfile}` : ""}`;
}

const spaceInstructionsHeader = "\n\n## Space Instructions\n";

export function withSpaceInstructions(
  systemPrompt: string,
  instructions?: string,
): string {
  const trimmed = instructions?.trim();
  return trimmed ? `${systemPrompt}${spaceInstructionsHeader}${trimmed}` : systemPrompt;
}

const turnContextHeader = "Context for this message, from Vektor:\n";
const unchangedDocumentNote =
  "\n## Current document\n- Unchanged; see the earlier context.";

export function buildTurnContext(
  history: ChatMessage[],
  timeZone: string,
  documentId?: string,
  documentType?: string | null,
  documentReadonly?: boolean,
): string {
  const section = documentEditingSection(documentId, documentType, documentReadonly);
  const lastStated = history.findLast(
    (m) =>
      m.role === "user" &&
      m.content?.startsWith(turnContextHeader) &&
      !m.content.endsWith(unchangedDocumentNote),
  );
  const repeated = section !== "" && lastStated?.content?.endsWith(section);
  return `${turnContextHeader}${describeNow(timeZone)}${repeated ? unchangedDocumentNote : section}`;
}

function recipeForDocumentType(documentType?: string | null): string {
  if (documentType === "canvas") return "canvas";
  if (documentType === "database" || documentType === "record") return "database";
  return "edit-text";
}

function documentEditingSection(
  documentId?: string,
  documentType?: string | null,
  documentReadonly?: boolean,
): string {
  if (!documentId) return "";

  if (documentReadonly) {
    const typeDescription = documentType ? ` (type "${documentType}")` : "";
    return `
## Current document
- The current document is read-only${typeDescription} and cannot be edited.
  If the user asks to change it, explain that it is read-only.`;
  }

  const recipeName = recipeForDocumentType(documentType);
  const recipe = getRecipe(recipeName);
  const mutationInstructions =
    documentType === "canvas"
      ? `- To change it, use \`edit_canvas\` with documentId \`${documentId}\`. Read elements with \`read_canvas\`; \`edit_canvas\` returns a preview of the change, and \`view_canvas\` renders any detail you need to inspect.`
      : documentType === "database" || documentType === "record"
        ? `- Its data lives in properties: change columns (the database's \`_schema\`) and cells (a row's properties) with \`update_document_properties\`, never with \`edit_document\`.`
        : `- To change it, ALWAYS use \`edit_document\` with documentId \`${documentId}\`.`;

  return `
## Editing the current document
- "this document" / "the page" = document ID \`${documentId}\`. Read it first with \`get_current_document\`.
${mutationInstructions}
${
  recipe
    ? `- Playbook (\`recipes\` tool, name: "${recipeName}"):\n${recipe.body
        .split("\n")
        .map((l) => `  ${l}`)
        .join("\n")}`
    : ""
}`;
}
