import figma from "figma";

const instance = figma.selectedInstance;

const text = instance.getString("Text");
const icon = instance.getString("Icon");
const isActive = instance.getBoolean("Active", {
  true: "true",
  false: "false",
});

// biome-ignore lint/style/noDefaultExport: Code Connect template files require default exports.
export default {
  example: figma.code`
<MenuLink
  href="#"
  text="${text}"
  icon="${icon}"
  isActive={${isActive}}
/>`,
  imports: ['import { MenuLink } from "#components/MenuLink.tsx";'],
  id: "menu-link",
};
