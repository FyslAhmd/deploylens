export function isLocalHealthPath(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//") && !/[?#\\\s\p{Cc}\p{Cf}]/u.test(value);
}
