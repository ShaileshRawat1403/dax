import * as PluginModule from "../plugin"
import { Share } from "../share/share"
import { Format } from "../format"
import { LSP } from "../lsp"
import { FileWatcher } from "../file/watcher"
import { File } from "../file"
import { Project } from "./project"
import { Bus } from "../bus"
import { Command } from "../command"
import { Instance } from "./instance"
import { Vcs } from "./vcs"
import { Log } from "@/util/log"
import { ShareNext } from "@/share/share-next"
import { Snapshot } from "../snapshot"
import { Truncate } from "../tool/truncation"
import { loadEnvHierarchy } from "@/env/load"
import { ModelsDev } from "../provider/models"
import { Global } from "@/global"

export async function InstanceBootstrap({ loadEnvironment = true } = {}) {
  Log.Default.info("bootstrapping", { directory: Instance.directory })
  await Global.ensureDirectories()
  if (loadEnvironment) loadEnvHierarchy(Instance.directory)
  ModelsDev.init()
  await PluginModule.Plugin.init()
  Share.init()
  ShareNext.init()
  Format.init()
  await LSP.init()
  FileWatcher.init()
  File.init()
  Vcs.init()
  Snapshot.init()
  Truncate.init()

  Bus.subscribe(Command.Event.Executed, async (payload) => {
    if (payload.properties.name === Command.Default.INIT) {
      await Project.setInitialized(Instance.project.id)
    }
  })
}
