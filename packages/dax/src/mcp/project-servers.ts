import { createHash } from "node:crypto"
import { Config } from "@/config/config"
import { Instance } from "@/project/instance"
import { Storage } from "@/storage/storage"
import { Context } from "@/util/context"

export namespace ProjectMcpServers {
  export type Remote = typeof Config.McpRemote._output

  function scope() {
    return createHash("sha256")
      .update(Instance.project.id + "\0" + Instance.directory)
      .digest("hex")
  }

  function key(name?: string) {
    return name === undefined ? ["managed-mcp", scope()] : ["managed-mcp", scope(), name]
  }

  export async function list() {
    let prefix: string[]
    try {
      prefix = key()
    } catch (error) {
      if (error instanceof Context.NotFound) return {}
      throw error
    }
    const entries = await Storage.list(prefix)
    return Object.fromEntries(
      await Promise.all(entries.map(async (entry) => [entry.at(-1)!, await Storage.read<Remote>(entry)] as const)),
    )
  }

  export async function effective(config: Config.Info) {
    return { ...config.mcp, ...(await list()) }
  }

  export async function save(name: string, config: Remote) {
    await Storage.write(key(name), config)
  }

  export async function remove(name: string) {
    await Storage.remove(key(name))
  }

  export async function credentialName(name: string) {
    if (!Object.hasOwn(await list(), name)) return name
    return (
      "project:" +
      createHash("sha256")
        .update(scope() + "\0" + name)
        .digest("hex")
    )
  }
}
