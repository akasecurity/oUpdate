// A table looked up by a word of the release (a command, a subcommand, a flag). It has no prototype: a word such as
// constructor or toString finds nothing, as any other word the table does not name.
export function table<T extends object>(entries: T): T {
  return Object.assign(Object.create(null) as object, entries) as T;
}
