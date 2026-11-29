/**
 * Reading and changing refs by their exact name, without following symbolic refs.
 *
 * git follows a symbolic ref by default, even a dangling one, so a create-only
 * update of refs/heads/x where x is a symref to a missing branch creates that
 * missing branch instead, and with --no-deref it silently replaces the symref.
 * Neither leaves the requested name or its referent as they were. git before
 * 2.46 has no create-only operation that also refuses a symbolic ref, so DAX
 * reads every ref it is about to create or delete literally first, refuses
 * symbolic ones, and then writes with no-deref so the operation can only ever
 * act on the name it checked. Between that check and the write, another
 * process could still turn the name into a symbolic ref; DAX does not guard
 * that window beyond git's own ref locking.
 */

export type GitResult = { exitCode: number; stdout: string; stderr: string }
export type GitRunner = (args: string[], stdin?: string) => Promise<GitResult>

export type RefState = { kind: "absent" } | { kind: "direct"; oid: string } | { kind: "symbolic"; target: string }

export async function readRefLiterally(git: GitRunner, ref: string): Promise<RefState> {
  const symbolic = await git(["symbolic-ref", "-q", ref])
  if (symbolic.exitCode === 0) return { kind: "symbolic", target: symbolic.stdout.trim() }
  if (symbolic.exitCode !== 1) throw new Error(`git symbolic-ref ${ref} failed: ${symbolic.stderr.trim()}`)
  // Not symbolic, so this is the ref's own value. show-ref --verify matches the full name exactly.
  const direct = await git(["show-ref", "--verify", "--hash", ref])
  if (direct.exitCode === 0) return { kind: "direct", oid: direct.stdout.trim() }
  return { kind: "absent" }
}

/** A transaction that creates refs by exact name only; each line is preceded by `option no-deref`. */
export function createOnlyTransaction(updates: { ref: string; oid: string }[]): string {
  return [
    "start",
    ...updates.flatMap(({ ref, oid }) => ["option no-deref", `create ${ref} ${oid}`]),
    "prepare",
    "commit",
    "",
  ].join("\n")
}

/** A transaction that deletes refs by exact name, each only if it still holds the expected object. */
export function deleteIfTransaction(deletes: { ref: string; oid: string }[]): string {
  return [
    "start",
    ...deletes.flatMap(({ ref, oid }) => ["option no-deref", `delete ${ref} ${oid}`]),
    "prepare",
    "commit",
    "",
  ].join("\n")
}
