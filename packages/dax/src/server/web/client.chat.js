/* global document */
import { reviewProjectUrl } from "/review/model.js"

const base = "/review/chats"
const byId = (id) => document.getElementById(id)
const chatQuery = (id) => new URLSearchParams({ chat: id }).toString()
const chatPath = (id) => `${base}/${encodeURIComponent(id)}`

async function api(path, { method = "GET", body, signal } = {}) {
  const response = await fetch(reviewProjectUrl(path), {
    method,
    cache: "no-store",
    signal: signal ?? (method === "GET" ? AbortSignal.timeout(10_000) : undefined),
    headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (response.status === 204) return
  const result = await response.json().catch(() => null)
  if (!response.ok || !result) {
    const error = new Error(
      result?.error ||
        (response.status === 401 ? "Sign in to this DAX workspace." : "DAX could not complete the request."),
    )
    error.status = response.status
    throw error
  }
  return result
}

function element(tag, content, className) {
  const node = document.createElement(tag)
  if (content) node.textContent = content
  if (className) node.className = className
  return node
}

export function createChat({ navigate, setTitle }) {
  const list = byId("chat-list")
  const form = byId("chat-form")
  const input = byId("chat-input")
  const scroll = byId("chat-thread").closest(".conversation-scroll")
  const progress = byId("chat-progress")
  const send = byId("chat-send")
  const drafts = new Map()
  const pending = new Set()
  const failures = new Map()
  const unsent = new Map()
  let project, model, modelTask, creating, selection, stream
  let items = []
  let listTask, listTimer
  let listDirty = false
  let connected = false
  let snapshotKey
  let renderedProgress

  function setText(target, text) {
    if (target.textContent !== text) target.textContent = text
  }

  function renderList() {
    const fragment = document.createDocumentFragment()
    const focused = document.activeElement?.dataset.chatId
    for (const item of items) {
      const link = element("a", item.title, "chat-link")
      link.href = reviewProjectUrl(`/review?${chatQuery(item.id)}`)
      link.dataset.chatId = item.id
      link.title = item.title
      if (selection?.id === item.id) link.setAttribute("aria-current", "page")
      fragment.append(link)
    }
    list.replaceChildren(fragment)
    if (focused) [...list.children].find((item) => item.dataset.chatId === focused)?.focus({ preventScroll: true })
  }

  function refreshList() {
    if (listTask) return listTask
    listTask = api(base)
      .then((result) => {
        const key = JSON.stringify(result)
        if (key !== snapshotKey) {
          items = result
          snapshotKey = key
          renderList()
        }
        setText(byId("chat-list-status"), items.length ? "" : "No conversations yet")
      })
      .catch(() => {
        list.replaceChildren()
        setText(byId("chat-list-status"), "Could not load conversations.")
      })
      .finally(() => {
        listTask = undefined
        if (listDirty) {
          listDirty = false
          refreshList()
        }
      })
    return listTask
  }

  function loadModel() {
    if (modelTask || !project?.canChat) return modelTask
    modelTask = api(base + "/model")
      .then((result) => {
        model = result.model
      })
      .catch(() => {
        model = false
      })
      .finally(() => {
        modelTask = undefined
        renderState()
      })
    renderState()
    return modelTask
  }

  function renderState() {
    const newButton = byId("new-chat")
    newButton.disabled = !project?.canChat || Boolean(creating)
    if (!selection) return
    const { id, data, readError } = selection
    const active = data && data.progress !== "idle"
    const busy = Boolean(pending.has(id) || active)
    const failure = failures.get(id) ?? ""
    let availability = ""
    if (project === undefined) availability = "Connecting to DAX…"
    else if (project === null) availability = "Workspace unavailable. Refresh to reconnect."
    else if (!project.canChat) availability = "Read-only workspace. Set DAX_SERVER_PASSWORD to send messages."
    else if (modelTask && !model) availability = "Loading chat model…"
    else if (!modelTask && model === null)
      availability = "No chat model is configured. Set up a model in the DAX CLI, then refresh."
    else if (!modelTask && model === false) availability = "Could not load the chat model. Refresh to retry."

    const notice = byId("chat-access")
    setText(notice, availability)
    notice.hidden = !availability
    setText(byId("chat-model"), model?.name ?? "")
    setText(byId("chat-failure"), failure)
    byId("chat-failure").hidden = !failure
    input.disabled = !project?.canChat
    send.disabled = Boolean(
      !project?.canChat || !model || busy || creating || readError || (id && !data) || !input.value.trim(),
    )
    input.placeholder = id && data?.messages.length ? "Write a follow-up" : "Message DAX"

    let status = ""
    if (creating) status = "Creating conversation…"
    else if (readError) status = readError
    else if (id && !data) status = "Loading conversation…"
    else if (busy) {
      if (data?.progress === "retry") status = "Retrying model response…"
      else if (data?.progress === "delayed") status = "Waiting for the model…"
      else status = "DAX is responding…"
      if (!connected) status += " Live updates disconnected. Checking for changes…"
    } else if (data?.messages.length && !failure) {
      const lastUser = data.messages.findLast((message) => message.role === "user")
      const reply = data.messages.findLast((message) => message.parentId === lastUser?.id)
      if (lastUser && (!reply?.completed || (!reply.failed && !reply.text.some(Boolean))))
        status = "The last response was interrupted. You can send a follow-up."
    }
    if (status !== renderedProgress) {
      setText(progress, status)
      progress.hidden = !status
      renderedProgress = status
    }
  }

  function renderThread() {
    const { id, data } = selection
    const title = data?.title ?? "Chat"
    setTitle((id ? title : "Chat") + " · DAX")
    const titleElement = byId("chat-title")
    setText(titleElement, title)
    titleElement.title = title
    const messages = byId("chat-messages")
    byId("chat-empty").hidden = Boolean(id && (!data || data.messages.length))
    const key = JSON.stringify(data?.messages ?? [])
    if (key === selection.rendered) return
    selection.rendered = key
    const follow = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 100
    const fragment = document.createDocumentFragment()
    for (const message of data?.messages ?? []) {
      if (!message.failed && !message.text.some(Boolean)) continue
      const article = element("article", undefined, "chat-message")
      article.dataset.role = message.role
      const label = message.role === "user" ? "You" : "DAX"
      article.append(element("h3", label, "chat-message-author"))
      for (const text of message.text) {
        if (text) article.append(element("div", text, "chat-message-text"))
      }
      if (message.failed)
        article.append(element("p", "The model could not finish this response.", "chat-message-error"))
      fragment.append(article)
    }
    messages.replaceChildren(fragment)
    if (follow || !selection.renderedOnce) scroll.scrollTop = scroll.scrollHeight
    selection.renderedOnce = Boolean(data?.messages.length)
  }

  async function refreshThread(current = selection) {
    if (!current?.id || current !== selection) return
    if (current.loading) {
      current.dirty = true
      return current.loading
    }
    const controller = new AbortController()
    current.controller = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
    current.loading = api(chatPath(current.id), { signal })
      .then((data) => {
        if (current !== selection) return
        current.data = data
        current.readError = ""
        recoverDraft(current.id, data)
        renderThread()
      })
      .catch((error) => {
        if (current !== selection) return
        current.readError =
          error.status === 404
            ? "Conversation not found in this project."
            : "Could not refresh this conversation. Reconnecting…"
      })
      .finally(() => {
        current.loading = undefined
        if (current !== selection) return
        renderState()
        if (current.dirty) {
          current.dirty = false
          scheduleThread()
        }
      })
    return current.loading
  }

  function scheduleThread() {
    const current = selection
    if (!current?.id || current.timer) return
    current.timer = globalThis.setTimeout(() => {
      current.timer = undefined
      refreshThread(current)
    }, 180)
  }

  function open(id) {
    if (selection?.id === id && selection) return
    close()
    selection = { id }
    input.value = drafts.get(id) ?? ""
    grow()
    renderList()
    renderThread()
    renderState()
    refreshThread()
    if (project?.canChat && model === undefined) loadModel()
  }

  function close() {
    if (!selection) return
    selection.controller?.abort()
    globalThis.clearTimeout(selection.timer)
    selection = undefined
  }

  function grow() {
    input.style.height = "auto"
    input.style.height = `${Math.min(input.scrollHeight, Math.round(globalThis.innerHeight * 0.3))}px`
  }

  async function create({ go = true } = {}) {
    if (creating) return
    const starting = globalThis.location.href
    if (!project?.canChat) {
      if (go) navigate("", { focusChat: true })
      return
    }
    failures.delete(undefined)
    creating = api(base, { method: "POST" })
    renderState()
    try {
      const item = await creating
      refreshList()
      if (go && starting === globalThis.location.href) navigate(chatQuery(item.id), { focusChat: true })
      return item
    } catch (error) {
      if (starting === globalThis.location.href) {
        if (go) navigate("", { focusChat: true })
        failures.set(
          undefined,
          error.status ? error.message : "Could not create a conversation. Reconnect and try again.",
        )
      }
    } finally {
      creating = undefined
      renderState()
    }
  }

  function recoverDraft(id, data) {
    const attempt = unsent.get(id)
    if (!attempt || (!attempt.rejected && data?.progress !== "idle")) return
    unsent.delete(id)
    const saved = data?.messages.some(
      (message) =>
        !attempt.previous.has(message.id) && message.role === "user" && message.text.join("\n") === attempt.text,
    )
    if (saved || drafts.has(id)) return
    drafts.set(id, attempt.draft)
    if (selection?.id === id) {
      input.value = attempt.draft
      grow()
    }
  }

  async function submit() {
    if (send.disabled || !selection) return
    const draft = input.value
    const text = draft.trim()
    let current = selection
    let id = current.id
    if (!id) {
      const item = await create({ go: false })
      if (!item || selection !== current) return
      id = item.id
      drafts.set(id, draft)
      navigate(chatQuery(id), { focusChat: true })
      current = selection
      drafts.delete(undefined)
    }
    const previous = new Set(current.data?.messages.map((message) => message.id))
    failures.delete(id)
    pending.add(id)
    drafts.delete(id)
    input.value = ""
    grow()
    scroll.scrollTop = scroll.scrollHeight
    renderState()
    let failure
    try {
      await api(chatPath(id) + "/message", { method: "POST", body: { text } })
    } catch (error) {
      failure = error
    } finally {
      if (selection?.id === id) {
        await refreshThread(selection)
        // A snapshot already in flight may predate the POST's result.
        if (selection?.id === id) await refreshThread(selection)
      }
      if (failure) {
        const data = selection?.id === id && !selection.readError ? selection.data : undefined
        const rejected = [400, 401, 403, 415, 422].includes(failure.status)
        unsent.set(id, { draft, text, previous, rejected })
        recoverDraft(id, data)
        failures.set(
          id,
          failure.status
            ? failure.message
            : "Connection lost while sending. DAX checks the saved messages before restoring your draft.",
        )
        if (failure.status === 422) loadModel()
      }
      pending.delete(id)
      if (selection?.id === id) grow()
      renderState()
      refreshList()
    }
  }

  function connect() {
    if (stream) return
    stream = new globalThis.EventSource(reviewProjectUrl("/review/events"))
    stream.addEventListener("open", () => {
      connected = true
      refreshList()
      refreshThread()
      renderState()
    })
    stream.addEventListener("error", () => {
      connected = false
      renderState()
    })
    stream.addEventListener("message", ({ data }) => {
      let event
      try {
        event = JSON.parse(data)
      } catch {
        return
      }
      const { type, properties: props } = event
      if (type === "server.instance.disposed") {
        connected = false
        renderState()
      }
      const id = props?.sessionID ?? props?.info?.sessionID ?? props?.part?.sessionID ?? props?.info?.id
      if (id && id === selection?.id) scheduleThread()
      if (["session.created", "session.updated", "session.deleted"].includes(type) && id?.endsWith("_webchat")) {
        globalThis.clearTimeout(listTimer)
        listTimer = globalThis.setTimeout(() => {
          if (listTask) listDirty = true
          else refreshList()
        }, 200)
      }
    })
  }

  list.addEventListener("click", (event) => {
    const link = event.target.closest("a[data-chat-id]")
    if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(chatQuery(link.dataset.chatId))
    byId("chat-title").focus({ preventScroll: true })
  })
  input.addEventListener("input", () => {
    if (selection) drafts.set(selection.id, input.value)
    grow()
    renderState()
  })
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
    if (event.metaKey || event.ctrlKey) return
    event.preventDefault()
    if (!send.disabled) form.requestSubmit()
  })
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    submit()
  })
  globalThis.addEventListener("resize", grow)
  globalThis.setInterval(() => {
    if (document.hidden) return
    if (!connected) refreshList()
    if (selection?.id) refreshThread()
  }, 5_000)
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      refreshList()
      refreshThread()
    }
  })

  return {
    open,
    close,
    create,
    focus: () => (input.disabled ? byId("chat-title") : input).focus(),
    items: () => items,
    refresh() {
      connect()
      refreshList()
      refreshThread()
      loadModel()
    },
    setProject(info) {
      project = info ?? null
      if (selection && project?.canChat) loadModel()
      renderState()
    },
    markCurrent() {
      for (const link of list.children) {
        if (link.dataset.chatId === selection?.id) link.setAttribute("aria-current", "page")
        else link.removeAttribute("aria-current")
      }
    },
    openItem: (id) => navigate(chatQuery(id)),
  }
}
