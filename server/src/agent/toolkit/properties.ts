export function isHiddenProperty(key: string): boolean {
  return key.startsWith("_");
}

export function hideInternalProperties(
  response: unknown,
  requested: string[] = [],
): unknown {
  if (!response || typeof response !== "object") return response;
  const keep = new Set(requested.map((key) => key.toLowerCase()));
  return Object.fromEntries(
    Object.entries(response).map(([key, value]) => {
      const properties = (value as { properties?: unknown } | null)?.properties;
      if (!properties || typeof properties !== "object") return [key, value];
      return [
        key,
        {
          ...value,
          properties: Object.fromEntries(
            Object.entries(properties).filter(
              ([name]) => !isHiddenProperty(name) || keep.has(name.toLowerCase()),
            ),
          ),
        },
      ];
    }),
  );
}
