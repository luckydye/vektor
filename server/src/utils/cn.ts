import { extendTailwindMerge } from "tailwind-merge";

/**
 * tailwind-merge does not know the design-system type utilities, so it treats
 * `text-ui` (and friends) as a text colour and drops them when a real colour
 * follows. Register them as font sizes.
 */
export const cn = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [
        {
          text: [
            "ui",
            "ui-xs",
            "ui-sm",
            "ui-lg",
            "prose",
            "title",
            "title-xs",
            "title-sm",
            "title-lg",
            "label",
            "interactive",
            "footnote",
            "small",
            "size-extra-small",
            "size-small",
            "size-normal",
            "size-medium",
            "size-large",
            "size-title",
            "size-display",
            "size-hero",
          ],
        },
      ],
    },
  },
});
