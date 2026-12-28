/**
 * "Ann", "Ann and Bob", "Ann, Bob and Cal": the way a person would say it. In a
 * module of its own, with no imports, so a page can use it as well as the server.
 */
export function joinNames(names: readonly string[]): string {
  if (names.length === 0) return "";
  const [firstName] = names;
  if (names.length === 1 && firstName) return firstName;
  const lastName = names[names.length - 1];
  if (!lastName) return "";
  return `${names.slice(0, -1).join(", ")} and ${lastName}`;
}
