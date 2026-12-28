import { createEffect, createSignal, createUniqueId, on, Show } from "solid-js";
import { isHexColor } from "#utils/color.ts";
import { spaceSlugRejection } from "#utils/reservedNames.ts";
import { slugify } from "#utils/slug.ts";
import { Dialog } from "./Dialog.tsx";
import { DialogFooter } from "./DialogFooter.tsx";
import { SpaceAppearance } from "./SpaceAppearance.tsx";

const DEFAULT_BRAND_COLOR = "#42516d";

interface Props {
  show?: boolean;
  onUpdateShow?: (value: boolean) => void;
  onCreate?: (data: {
    name: string;
    slug: string;
    brandColor: string;
    logoSvg: string;
  }) => void | Promise<void>;
}

export function CreateSpaceDialog(props: Props) {
  const id = `create-space-${createUniqueId()}`;
  const [name, setName] = createSignal("");
  const [slug, setSlug] = createSignal("");
  const [brandColor, setBrandColor] = createSignal(DEFAULT_BRAND_COLOR);
  const [logoSvg, setLogoSvg] = createSignal("");
  const [formError, setFormError] = createSignal("");
  const [pending, setPending] = createSignal(false);

  function reset() {
    setName("");
    setSlug("");
    setBrandColor(DEFAULT_BRAND_COLOR);
    setLogoSvg("");
    setFormError("");
  }

  function handleClose() {
    setFormError("");
    props.onUpdateShow?.(false);
  }

  async function handleSubmit(event: Event) {
    event.preventDefault();
    if (pending()) return;

    if (!name().trim()) return setFormError("Please enter a space name");
    if (!slug().trim()) return setFormError("Please enter a slug");
    const slugRejection = spaceSlugRejection(slug());
    if (slugRejection) return setFormError(slugRejection);
    if (!isHexColor(brandColor())) {
      return setFormError("Please enter a valid hex color (e.g., #42516d)");
    }

    setFormError("");
    setPending(true);
    try {
      await props.onCreate?.({
        name: name().trim(),
        slug: slug().trim(),
        brandColor: brandColor(),
        logoSvg: logoSvg(),
      });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to create space");
      return;
    } finally {
      setPending(false);
    }
    reset();
    handleClose();
  }

  createEffect(
    on(
      () => props.show,
      (show) => {
        if (!show) reset();
      },
      { defer: true },
    ),
  );

  return (
    <Dialog
      show={props.show}
      title="New space"
      onUpdateShow={(value) => {
        if (!value) handleClose();
      }}
      footer={
        <DialogFooter
          form={`${id}-form`}
          confirmLabel="Create"
          pendingLabel="Creating…"
          pending={pending()}
          onCancel={handleClose}
        />
      }
    >
      <form id={`${id}-form`} onSubmit={handleSubmit} class="space-y-4">
        <div>
          <label for={`${id}-name`} class="form-label">
            Space Name
          </label>
          <div class="flex gap-2">
            <SpaceAppearance
              name={name()}
              brandColor={brandColor()}
              logo={logoSvg()}
              onUpdateBrandColor={setBrandColor}
              onUpdateLogo={setLogoSvg}
            />
            <input
              id={`${id}-name`}
              type="text"
              required
              value={name()}
              class="form-control"
              placeholder="My Space"
              onInput={(event) => {
                setName(event.currentTarget.value);
                setSlug(slugify(event.currentTarget.value));
              }}
            />
          </div>
        </div>

        <div>
          <label for={`${id}-slug`} class="form-label">
            Slug
          </label>
          <input
            id={`${id}-slug`}
            type="text"
            required
            pattern="[a-z0-9-]+"
            value={slug()}
            class="form-control"
            placeholder="my-wiki"
            onInput={(event) => setSlug(event.currentTarget.value)}
          />
          <p class="form-hint">Lowercase letters, numbers and single inner hyphens</p>
        </div>

        <Show when={formError()}>
          <p class="form-error">{formError()}</p>
        </Show>
      </form>
    </Dialog>
  );
}
