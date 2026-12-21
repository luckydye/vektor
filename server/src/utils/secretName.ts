export function sanitizeSecretName(value: string): string {
  const name = value.trim();
  if (!name) {
    throw new Error("Secret name is required");
  }
  if (name.length > 128) {
    throw new Error("Secret name must be <= 128 characters");
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
    throw new Error("Secret name may only contain letters, numbers, '.', '_' and '-'");
  }
  if (name.startsWith("__")) {
    throw new Error("Secret name is reserved for internal use");
  }
  return name;
}
