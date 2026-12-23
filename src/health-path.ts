export function isLocalHealthPath(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//") && !/[?#\\\s\u0000-\u001f\u007f]/u.test(value);
}
