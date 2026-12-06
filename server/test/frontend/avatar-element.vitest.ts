import { describe, expect, it } from "vitest";
import avatarRobot from "#assets/avatars/robot.svg?raw";
import "#components/AvatarElement.ts";

const robotFace = `data:image/svg+xml,${encodeURIComponent(avatarRobot)}`;


function mountAvatar(attributes: Record<string, string>): HTMLElement {
  const element = document.createElement("vektor-avatar");
  for (const [name, value] of Object.entries(attributes)) {
    element.setAttribute(name, value);
  }
  document.body.append(element);
  return element;
}

function isNeutral(element: HTMLElement): boolean {
  return !!element.shadowRoot?.querySelector(".avatar-placeholder");
}

function renderedSource(element: HTMLElement): string {
  const image = element.shadowRoot?.querySelector("img");
  return image?.getAttribute("src") ?? "";
}

describe("<vektor-avatar> faces", () => {
  it('draws a robot for kind="credential"', () => {
    const element = mountAvatar({
      "user-id": "token_d69fb9f4-06a0-46ff-9117-9473fb0e0c8d",
      kind: "credential",
      size: "28",
    });

    expect(renderedSource(element)).toBe(robotFace);
  });

  it("draws human features for a person, credential-shaped id or not", () => {
    const person = mountAvatar({ "user-id": "SPWkchDrqfDdMPxDU2QRuoJGyPmVhCRt" });
    const shaped = mountAvatar({ "user-id": "token_not_actually_a_credential" });

    for (const element of [person, shaped]) {
      expect(renderedSource(element)).not.toBe(robotFace);
      expect(isNeutral(element)).toBe(false);
    }
  });

  it('keeps human features on kind="person", lookup or no lookup', () => {
    const element = mountAvatar({ "user-id": "u_gone", kind: "person" });
    expect(isNeutral(element)).toBe(false);
    expect(renderedSource(element)).not.toBe(robotFace);
  });

  it("asks the server about an id it was given no kind for", () => {
    const element = mountAvatar({ "user-id": "token_d69fb9f4" });
    expect(renderedSource(element)).not.toBe(robotFace);
  });
});
