import { render } from "solid-js/web";
import { afterEach, describe, expect, it } from "vitest";


class PropOnlyElement extends HTMLElement {
  received: string | null = null;
  set payload(value: string) {
    this.received = value;
  }
}

class AttrOnlyElement extends HTMLElement {
  static get observedAttributes() {
    return ["mode", "user-id"];
  }
  get mode() {
    return this.getAttribute("mode") ?? "default";
  }
}

customElements.define("test-prop-only", PropOnlyElement);
customElements.define("test-attr-only", AttrOnlyElement);

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

function mount(node: () => unknown): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(node as never, host));
  return host;
}

describe("custom element binding namespaces", () => {
  it("an un-namespaced dynamic attribute is dropped entirely", () => {
    const value = () => "doc_1";
    const host = mount(() => <test-attr-only data-document-id={value()} />);
    const el = host.firstElementChild as HTMLElement;
    expect(el.getAttribute("data-document-id")).toBeNull();
    expect(el.outerHTML).toBe("<test-attr-only></test-attr-only>");
  });

  it("prop: reaches a property-only setter", () => {
    const host = mount(() => <test-prop-only prop:payload="from-prop" />);
    const el = host.firstElementChild as PropOnlyElement;
    expect(el.received).toBe("from-prop");
  });

  it("attr: does not reach a property-only setter", () => {
    const host = mount(() => <test-prop-only attr:payload="from-attr" />);
    const el = host.firstElementChild as PropOnlyElement;
    expect(el.getAttribute("payload")).toBe("from-attr");
    expect(el.received).toBeNull();
  });

  it("a static string lands as an attribute, so a getter over one works", () => {
    const host = mount(() => <test-attr-only mode="review" />);
    const el = host.firstElementChild as AttrOnlyElement;
    expect(el.getAttribute("mode")).toBe("review");
    expect(el.mode).toBe("review");
  });

  it("attr: is what makes user-id reach <vektor-avatar>", () => {
    const value = () => "user_ada";
    const host = mount(() => <test-attr-only attr:user-id={value()} />);
    const el = host.firstElementChild as AttrOnlyElement;
    expect(el.getAttribute("user-id")).toBe("user_ada");
  });

  it("attr: makes a dynamic data-* land, which page-target depends on", () => {
    const value = () => "doc_1";
    const host = mount(() => <test-attr-only attr:data-document-id={value()} />);
    const el = host.firstElementChild as HTMLElement;
    expect(el.getAttribute("data-document-id")).toBe("doc_1");
  });

  it("a dynamic name matching a getter-only property throws", () => {
    const value = () => "review";
    expect(() => mount(() => <test-attr-only mode={value()} />)).toThrow(
      /readonly|setter/i,
    );
  });

  it("attr: reaches an observed attribute when the value is dynamic", () => {
    const value = () => "review";
    const host = mount(() => <test-attr-only attr:mode={value()} />);
    const el = host.firstElementChild as AttrOnlyElement;
    expect(el.mode).toBe("review");
  });
});
