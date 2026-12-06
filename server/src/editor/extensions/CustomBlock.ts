import type { CommandProps } from "@tiptap/core";
import { Node } from "@tiptap/core";
import type { TagParseRule } from "@tiptap/pm/model";
import { CONTENT_CONTAINER_TAGS, isHtmlBlockTag } from "#documents/schema/specs.ts";
import { nodeFromSpec, specParseRules } from "./specSchema.ts";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    customBlock: {
      insertCustomBlock: (attributes?: {
        blockType?: string;
        props?: unknown;
      }) => ReturnType;
    };
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "html-block": HTMLElement;
  }
}

function isNestedInContentNode(element: HTMLElement): boolean {
  let parent = element.parentElement;
  while (parent) {
    const tagName = parent.tagName.toLowerCase();
    if (CONTENT_CONTAINER_TAGS.has(tagName) || parent.hasAttribute("data-type")) {
      return true;
    }
    parent = parent.parentElement;
  }
  return false;
}

export const CustomBlock = Node.create({
  name: "customBlock",
  ...nodeFromSpec("customBlock"),

  parseHTML(): TagParseRule[] {
    return [
      ...specParseRules("customBlock"),
      {
        tag: "*",
        priority: 1,
        getAttrs: (element) => {
          if (typeof element === "string") return false;
          if (!isHtmlBlockTag(element.tagName.toLowerCase())) return false;
          if (isNestedInContentNode(element)) return false;
          return { blockType: "html", props: { html: element.outerHTML } };
        },
      },
    ];
  },

  addCommands() {
    return {
      insertCustomBlock:
        (attributes?: { blockType?: string; props?: unknown }) =>
        ({ commands }: CommandProps) => {
          return commands.insertContent({
            type: this.name,
            attrs: {
              blockType: attributes?.blockType ?? "html",
              props: attributes?.props ?? { html: "<p>Enter HTML content here</p>" },
            },
          });
        },
    };
  },
});
