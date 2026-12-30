import type { Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import {
  isAccessDenied,
  ResourceUnavailableError,
  ShareLinkPasswordRequiredError,
} from "#acl/errors.ts";
import {
  authenticateShareLink,
  SHARE_COOKIE,
  verifyAccess,
  withShareLink,
} from "#acl/guards.ts";
import { canCreateSpace } from "#acl/identity.ts";
import { listInvitationsFor } from "#acl/invitations.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { getUserSpaceRole } from "#acl/spaceAccess.ts";
import { readableDocumentIds } from "#acl/store.ts";
import { resolveClientIp } from "#api/clientIp.ts";
import { withSetCookie } from "#api/http.ts";
import { checkRateLimit, SHARE_LINK_ROUTE_PATTERN } from "#api/rateLimit.ts";
import type { ApiBindings, ApiContext } from "#api/server/types.ts";
import { getPublicEnv, hasSpacesOverview, isHttpsSite, isNoAuthMode } from "#config";
import { invoke } from "#core/client.ts";
import apiMd from "#docs/api.md" with { type: "text" };
import extensionsMd from "#docs/extensions.md" with { type: "text" };
import permissionsMd from "#docs/permissions.md" with { type: "text" };
import { resolvePublishedDocumentContent } from "#documents/publishedContent.ts";
import { documentTitle } from "#documents/title.ts";
import { getUploadImageAspectRatio } from "#files/imageDimensions.ts";
import { appLogger } from "#observability/logger.ts";
import type { Services } from "#services/services.ts";
import { getSpaceBySlug } from "#spaces/spaces.ts";
import { requestScope } from "#utils/requestScope.ts";
import {
  MIN_SIDEBAR_WIDTH,
  parseSidebarWidth,
  SIDEBAR_WIDTH_KEY,
} from "#utils/sidebarState.ts";
import {
  isInstancePath,
  siteUrl,
  spacePath,
  spaceSlugOfHost,
  spacesDomain,
  spaceUrl,
} from "#utils/spaceAddress.ts";
import { spaceColorAt } from "#utils/spaceLogo.ts";
import { LAST_VISITED_SPACE_KEY, resolveActiveSpaceSlug } from "./activeSpace.ts";
import { renderMarkdown } from "./docs/markdown.ts";
import { DOCS_SECTIONS, type DocsSection, isDocsSection } from "./docs/navigation.ts";
import { preferredLang } from "./locale.ts";
import type { WebRuntime } from "./runtime.ts";

const DOCS_MARKDOWN: Record<DocsSection, string> = {
  api: apiMd,
  permissions: permissionsMd,
  extensions: extensionsMd,
};

const renderedDocsCache = new Map<DocsSection, ReturnType<typeof renderMarkdown>>();

function renderedDocs(section: DocsSection) {
  let rendered = renderedDocsCache.get(section);
  if (!rendered) {
    rendered = renderMarkdown(DOCS_MARKDOWN[section]);
    renderedDocsCache.set(section, rendered);
  }
  return rendered;
}

const LAST_VISITED_MAX_AGE_SECONDS = 60 * 60 * 24 * 90;

const SHARE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
};

function withHeaders(response: Response, headers: Record<string, string>): Response {
  for (const [name, value] of Object.entries(headers)) {
    response.headers.set(name, value);
  }
  return response;
}

function basicAuthPassword(header: string | null): string | null {
  if (!header?.startsWith("Basic ")) return null;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  return separator === -1 ? null : decoded.slice(separator + 1);
}

function basicRealm(name: string | null): string {
  const printable = (name ?? "").replace(/[^\x20-\x7e]/g, "").replace(/["\\]/g, "");
  return printable.trim().slice(0, 64) || "Shared page";
}

function requestInfo(c: ApiContext) {
  const url = new URL(c.req.url);
  return {
    url,
    lang: preferredLang(c.req.header("accept-language")),
    user: c.var.user,
    session: c.var.session,
    publicEnv: c.var.publicEnv,
    services: c.var.services,
  };
}

/** The path and query the browser shows, without the space where that is the host. */
function pathOnHost(url: URL, spaceSlug: string): string {
  const path = spacesDomain() ? url.pathname.slice(spaceSlug.length + 1) : url.pathname;
  return `${path || "/"}${url.search}`;
}

function addressOf(url: URL, spaceSlug: string): string {
  return spaceUrl(spaceSlug, pathOnHost(url, spaceSlug));
}

/** Where a page of a space belongs that was asked for on the site itself. */
function redirectToSpaceHost(url: URL, spaceSlug: string): string | null {
  if (!spacesDomain() || spaceSlugOfHost(url.host)) return null;
  return addressOf(url, spaceSlug);
}

type RequestInfo = ReturnType<typeof requestInfo>;

/** Whether an invitation waits at `/spaces` for an answer. */
async function isInvited(
  { authDb }: Pick<Services, "authDb">,
  user: RequestInfo["user"],
): Promise<boolean> {
  return !!user && (await listInvitationsFor(authDb, user, null)).length > 0;
}

export function registerWebRoutes(app: Hono<ApiBindings>, web: WebRuntime): void {
  // A space's host shows nothing but the space, whose pages all arrive with it in the path.
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    const spaceSlug = spaceSlugOfHost(url.host);
    if (spaceSlug && url.pathname.split("/")[1] !== spaceSlug) {
      return c.redirect(siteUrl(`${url.pathname}${url.search}`));
    }
    await next();
  });

  app.use("*", async (c, next) => {
    const services: Services = c.var.services;
    const {
      user,
      session,
      setCookie: renewedCookie,
    } = await services.identity.resolve(c.req.raw.headers);
    c.set("publicEnv", getPublicEnv());
    c.set("user", user);
    c.set("session", session);
    const response = await requestScope.withinResponse(async () => {
      await next();
      return c.res;
    });
    c.res = withSetCookie(response, renewedCookie);
  });

  function notFoundPage(info: RequestInfo, headers: Record<string, string> = {}) {
    return web.html(
      "notFound",
      { lang: info.lang },
      { lang: info.lang, title: "Page not found · Vektor", publicEnv: info.publicEnv },
      { status: 404, headers },
    );
  }

  app.notFound(async (c) => notFoundPage(requestInfo(c)));

  app.get("/", async (c) => {
    const { session, user, services } = requestInfo(c);
    if (!session) return c.redirect("/login");

    const activeSpaceSlug = await resolveActiveSpaceSlug(
      services,
      user?.id,
      getCookie(c, LAST_VISITED_SPACE_KEY),
    );
    const toSpace = activeSpaceSlug && !(await isInvited(services, user));
    return c.redirect(toSpace ? spaceUrl(activeSpaceSlug, "") : "/spaces");
  });

  app.get("/new/document", async (c) => {
    const { session, user, services } = requestInfo(c);
    if (!session) return c.redirect("/login");

    const activeSpaceSlug = await resolveActiveSpaceSlug(
      services,
      user?.id,
      getCookie(c, LAST_VISITED_SPACE_KEY),
    );
    return c.redirect(activeSpaceSlug ? spaceUrl(activeSpaceSlug, "/new") : "/spaces");
  });

  app.get("/login", async (c) => {
    const { url, lang, publicEnv, services } = requestInfo(c);
    const next = url.searchParams.get("next");
    let nextUrl: URL | null = null;
    try {
      nextUrl = next ? new URL(next, url) : null;
    } catch {}
    let callbackURL = "/";
    if (
      nextUrl?.origin === url.origin &&
      !nextUrl.pathname.startsWith("//") &&
      !nextUrl.pathname.startsWith("/\\")
    ) {
      callbackURL = nextUrl.pathname + nextUrl.search;
    } else if (
      nextUrl &&
      nextUrl.protocol === url.protocol &&
      spaceSlugOfHost(nextUrl.host)
    ) {
      callbackURL = nextUrl.href;
    }
    const signInPath = services.identity.signInPath(callbackURL);
    if (signInPath) {
      return web.html(
        "issuerLogin",
        { lang, signInPath },
        { lang, title: "Vektor", publicEnv },
      );
    }
    const loginHint = url.searchParams.get("login_hint") ?? undefined;

    return web.html(
      "login",
      {
        lang,
        methods: {
          password: publicEnv.AUTH_LOGIN !== "false",
          google: publicEnv.GOOGLE_AUTH_ENABLED === "1",
          sso: publicEnv.OAUTH_PROVIDER_ID,
          peers: publicEnv.VEKTOR_PEERS_ENABLED === "1",
        },
        callbackURL,
        loginHint,
      },
      { lang, title: "Vektor", publicEnv },
    );
  });

  app.get("/consent", async (c) => {
    const { url, lang, user, publicEnv } = requestInfo(c);
    // The consent flow only reaches here signed in; sign in first and the
    // authorization resumes on the way back.
    if (!user) {
      return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`);
    }

    return web.html(
      "consent",
      {
        lang,
        clientId: url.searchParams.get("client_id") ?? "",
        scope: url.searchParams.get("scope") ?? "",
      },
      { lang, title: "Vektor", publicEnv },
    );
  });

  app.get("/desktop-login", async (c) => {
    const { url, lang, user, session, publicEnv } = requestInfo(c);
    const challenge = url.searchParams.get("challenge") ?? "";
    if (!/^[0-9a-f]{64}$/.test(challenge)) {
      return new Response("Invalid sign-in link", { status: 400 });
    }
    if (!session || !user) {
      return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`);
    }

    return web.html(
      "desktopLogin",
      { lang, challenge, name: user.name, email: user.email },
      { lang, title: "Vektor", publicEnv },
    );
  });

  app.get("/spaces", async (c) => {
    const { url, lang, user, session, publicEnv, services } = requestInfo(c);
    if (!session || !user) {
      return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`);
    }

    let start: { spaceSlug: string | null } | undefined;
    if (!hasSpacesOverview()) {
      const spaceSlug = await resolveActiveSpaceSlug(
        services,
        user.id,
        getCookie(c, LAST_VISITED_SPACE_KEY),
      );
      const invited =
        url.searchParams.has("invitation") || (await isInvited(services, user));
      if (spaceSlug && !invited) return c.redirect(spaceUrl(spaceSlug, ""));
      // Without accounts there is no invitation to wait for and nobody to sign out.
      if (!spaceSlug && isNoAuthMode()) return c.redirect("/spaces/new");
      start = { spaceSlug };
    }

    const initialTab = url.searchParams.get("tab") === "users" ? "users" : "spaces";
    return web.html(
      "spaces",
      {
        cacheScope: `user:${user.id}`,
        lang,
        initialTab,
        start,
      },
      {
        lang,
        title: "Spaces",
        publicEnv,
        sidebarWidth: start ? undefined : MIN_SIDEBAR_WIDTH,
      },
    );
  });

  app.get("/spaces/new", async (c) => {
    const { url, lang, user, session, publicEnv, services } = requestInfo(c);
    if (!session || !user) {
      return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`);
    }
    if (!(await canCreateSpace(services, user.id))) return c.redirect("/spaces");

    // `/spaces` leads straight back here from a server without accounts and spaces.
    const closable =
      !isNoAuthMode() ||
      hasSpacesOverview() ||
      (await resolveActiveSpaceSlug(services, user.id, undefined)) !== null;
    return web.html(
      "createSpace",
      {
        cacheScope: `user:${user.id}`,
        lang,
        initialColor: spaceColorAt(Date.now()),
        closable,
      },
      { lang, title: "New space", publicEnv, sidebarWidth: MIN_SIDEBAR_WIDTH },
    );
  });

  app.get("/docs", async (c) => {
    const { lang, publicEnv } = requestInfo(c);
    return web.html(
      "docsIndex",
      { currentPath: "/docs" },
      { lang, title: "Docs - Vektor", publicEnv },
    );
  });

  app.get("/docs/:section", async (c, next) => {
    const { lang, publicEnv } = requestInfo(c);
    const section = c.req.param("section");

    if (section.endsWith(".md")) {
      const name = section.slice(0, -".md".length);
      if (!isDocsSection(name)) return new Response("Not found", { status: 404 });
      return new Response(DOCS_MARKDOWN[name], {
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
      });
    }

    if (!isDocsSection(section)) {
      await next();
      return;
    }

    const { html, headings } = renderedDocs(section);
    return web.html(
      "docsMarkdown",
      {
        currentPath: `/docs/${section}`,
        html,
        outline: headings.filter((heading) => heading.depth === 2),
      },
      { lang, title: DOCS_SECTIONS[section], publicEnv },
    );
  });

  app.get("/:spaceSlug/s/:linkId", (c) => sharePage(c, undefined));
  app.get("/:spaceSlug/s/:linkId/*", (c) => {
    const documentPath = c.req.path.split("/").slice(4).join("/");
    return sharePage(c, documentPath || undefined);
  });

  async function sharePage(c: ApiContext, requestedDocumentId: string | undefined) {
    const info = requestInfo(c);
    const { services, lang } = info;
    const spaceSlug = c.req.param("spaceSlug") ?? "";
    const linkId = c.req.param("linkId") ?? "";

    const elsewhere = redirectToSpaceHost(info.url, spaceSlug);
    if (elsewhere) return c.redirect(elsewhere);

    const respond = (response: Response) => withHeaders(response, SHARE_HEADERS);
    const notFound = () => notFoundPage(info, SHARE_HEADERS);

    const limit = checkRateLimit({
      pattern: SHARE_LINK_ROUTE_PATTERN,
      method: c.req.method,
      ip: resolveClientIp(c.env.clientAddress, c.req.header("x-forwarded-for")),
    });
    if (limit && !limit.allowed) {
      appLogger.warn("Share link rate limit exceeded", {
        key: limit.key,
        blocked: limit.blocked,
      });
      return respond(
        new Response("Too many requests", {
          status: 429,
          headers: { "Retry-After": String(limit.retryAfterSeconds) },
        }),
      );
    }

    let link: Awaited<ReturnType<typeof authenticateShareLink>>;
    try {
      link = await authenticateShareLink(
        services,
        spaceSlug,
        linkId,
        basicAuthPassword(c.req.header("Authorization") ?? null),
      );
    } catch (error) {
      if (error instanceof ResourceUnavailableError) return notFound();
      if (error instanceof ShareLinkPasswordRequiredError) {
        return respond(
          new Response("Password required", {
            status: 401,
            headers: {
              "WWW-Authenticate": `Basic realm="${basicRealm(error.linkName)}", charset="UTF-8"`,
            },
          }),
        );
      }
      throw error;
    }

    const documentId = requestedDocumentId || link.resourceId;

    if (link.resourceType === ResourceType.DOCUMENT && documentId !== link.resourceId) {
      return notFound();
    }

    try {
      await verifyAccess(
        services,
        link.spaceId,
        { type: ResourceType.DOCUMENT, id: documentId },
        link.aclUserId,
        Permission.VIEWER,
      );
    } catch (error) {
      if (isAccessDenied(error)) return notFound();
      throw error;
    }

    const record = await invoke(link.spaceId, "documents.get", { id: documentId });
    if (!record) return notFound();
    const publishedRev = record.publishedRev;
    if (publishedRev === null) return notFound();

    const htmlRenderedDocumentTypes = new Set(["document", "record"]);
    const rendersAsHtml = htmlRenderedDocumentTypes.has(record.type ?? "document");
    const publishedContent = await invoke(link.spaceId, "revisions.getContent", {
      documentId,
      rev: publishedRev,
    });
    if (publishedContent === null) return notFound();

    const children =
      link.resourceType === ResourceType.DOCUMENT_TREE
        ? (
            await invoke(link.spaceId, "documents.children", {
              parentId: documentId,
              readable: await readableDocumentIds(services, link.spaceId, {
                userId: link.aclUserId,
                userGroups: [],
              }),
            })
          ).documents
        : [];

    const title = documentTitle(record, lang);
    const response = await web.html(
      "share",
      {
        title,
        spaceId: link.spaceId,
        documentId,
        publishedContent: rendersAsHtml ? publishedContent : null,
        documentType: record.type ?? "document",
        children: children.map((child) => ({
          href: spacePath(spaceSlug, `/s/${linkId}/${child.id}`),
          title: documentTitle(child, lang),
        })),
      },
      { lang, title, publicEnv: info.publicEnv },
    );

    setCookie(
      c,
      SHARE_COOKIE,
      withShareLink(c.req.header("cookie") ?? null, link.carried),
      {
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
        secure: isHttpsSite(),
      },
    );
    return respond(copyPendingCookies(c, response));
  }

  app.get("/:spaceSlug", spacePage);
  app.get("/:spaceSlug/*", spacePage);

  async function spacePage(c: ApiContext) {
    const info = requestInfo(c);
    const { services, url, lang, user, session } = info;

    const spaceSlug = c.req.param("spaceSlug");
    if (!spaceSlug) return c.redirect("/");
    if (isInstancePath(spaceSlug)) return notFoundPage(info);

    const elsewhere = redirectToSpaceHost(url, spaceSlug);
    if (elsewhere) return c.redirect(elsewhere);

    const spaceUnavailableResponse = (): Response => {
      if (!session) {
        const login = spacesDomain()
          ? siteUrl(`/login?next=${encodeURIComponent(addressOf(url, spaceSlug))}`)
          : "/login";
        return new Response(null, { status: 302, headers: { Location: login } });
      }
      return new Response(null, { status: 403, statusText: "Forbidden" });
    };

    const space = await getSpaceBySlug(services, spaceSlug);
    if (!space) return spaceUnavailableResponse();

    const docSlugMatch = url.pathname.match(/\/doc\/(.+)$/);
    const settingsPath =
      url.pathname === `/${space.slug}/settings` ||
      url.pathname.startsWith(`/${space.slug}/settings/`);

    if (settingsPath) {
      if (!session) return spaceUnavailableResponse();

      try {
        await verifyAccess(
          services,
          space.id,
          { type: ResourceType.SPACE, id: space.id },
          user?.id ?? "",
          Permission.OWNER,
        );
      } catch (error) {
        if (!isAccessDenied(error)) throw error;
        return spaceUnavailableResponse();
      }
    }

    const storedDocumentRecord = docSlugMatch
      ? await invoke(space.id, "documents.getBySlug", { slug: docSlugMatch[1] })
      : null;

    async function holdsDocumentViewerRole(documentId: string): Promise<boolean> {
      try {
        await verifyAccess(
          services,
          space!.id,
          { type: ResourceType.DOCUMENT, id: documentId },
          user?.id ?? null,
          Permission.VIEWER,
        );
        return true;
      } catch (error) {
        if (!isAccessDenied(error)) throw error;
        return false;
      }
    }

    const readableDocumentRecord =
      storedDocumentRecord && (await holdsDocumentViewerRole(storedDocumentRecord.id))
        ? storedDocumentRecord
        : null;

    if (!readableDocumentRecord) {
      try {
        await verifyAccess(
          services,
          space.id,
          { type: ResourceType.SPACE, id: space.id, anyGrantInSpace: true },
          user?.id ?? null,
          Permission.VIEWER,
        );
      } catch (error) {
        if (!isAccessDenied(error)) throw error;
        return spaceUnavailableResponse();
      }
    }

    if (docSlugMatch && !storedDocumentRecord) {
      const documentById = await invoke(space.id, "documents.get", {
        id: docSlugMatch[1],
      });
      if (documentById && (await holdsDocumentViewerRole(documentById.id))) {
        return c.redirect(spaceUrl(space.slug, `/doc/${documentById.slug}${url.search}`));
      }
    }

    const documentRecord = readableDocumentRecord
      ? await resolvePublishedDocumentContent(space.id, {
          ...readableDocumentRecord,
          content:
            (await invoke(space.id, "documents.content", {
              id: readableDocumentRecord.id,
            })) ?? "",
        })
      : null;
    const initialDocument = documentRecord
      ? JSON.parse(JSON.stringify(documentRecord))
      : undefined;

    if (initialDocument) {
      initialDocument.headerImageAspectRatio = await getUploadImageAspectRatio(
        services.authDb,
        space.id,
        initialDocument.properties.headerImage,
      );
    }

    if (session) {
      setCookie(c, LAST_VISITED_SPACE_KEY, space.slug, {
        path: "/",
        maxAge: LAST_VISITED_MAX_AGE_SECONDS,
        sameSite: "Lax",
        httpOnly: true,
        domain: spacesDomain() ?? undefined,
      });
    }

    const userRole = user ? await getUserSpaceRole(services, space, user.id) : undefined;
    const initialSpace = JSON.parse(JSON.stringify({ ...space, userRole }));

    const initialSidebarWidth = parseSidebarWidth(getCookie(c, SIDEBAR_WIDTH_KEY));

    const response = await web.html(
      "space",
      {
        url: pathOnHost(url, spaceSlug),
        initialSpace,
        initialDocument,
        initialSidebarWidth,
        cacheScope: user?.id ? `user:${user.id}` : "public",
        lang,
      },
      {
        lang,
        title: space.name,
        publicEnv: info.publicEnv,
        brandColor: space.preferences?.brandColor,
        spaceId: space.id,
        sidebarWidth: initialSidebarWidth,
        entered: URL.parse(c.req.header("referer") ?? "")?.pathname === "/spaces/new",
      },
    );
    return copyPendingCookies(c, response);
  }
}

function copyPendingCookies(c: Context, response: Response): Response {
  for (const cookie of c.res.headers.getSetCookie()) {
    response.headers.append("Set-Cookie", cookie);
  }
  return response;
}
