import { randomBytes } from "node:crypto";

export function newRequestId(): string {
  return randomBytes(8).toString("hex");
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function xmlDocument(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${body}`;
}

export function s3XmlResponse(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
  options: { head?: boolean; requestId?: string } = {},
): Response {
  const xml = xmlDocument(body);
  const responseHeaders = new Headers({
    "Content-Type": "application/xml",
    "x-amz-request-id": options.requestId ?? newRequestId(),
    ...headers,
  });
  if (options.head) {
    responseHeaders.set("Content-Length", String(Buffer.byteLength(xml)));
    return new Response(null, { status, headers: responseHeaders });
  }
  responseHeaders.set("Content-Length", String(Buffer.byteLength(xml)));
  return new Response(xml, { status, headers: responseHeaders });
}

export function s3ErrorResponse(
  method: string,
  status: number,
  code: string,
  message: string,
  resource?: string,
  headers: Record<string, string> = {},
): Response {
  const requestId = newRequestId();
  const body = [
    "<Error>",
    `<Code>${escapeXml(code)}</Code>`,
    `<Message>${escapeXml(message)}</Message>`,
    ...(resource ? [`<Resource>${escapeXml(resource)}</Resource>`] : []),
    `<RequestId>${escapeXml(requestId)}</RequestId>`,
    "</Error>",
  ].join("");
  return s3XmlResponse(
    body,
    status,
    { "x-amz-request-id": requestId, ...headers },
    { head: method === "HEAD", requestId },
  );
}
