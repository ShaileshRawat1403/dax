import { expect, test } from "bun:test"
import { createBrowserSafe } from "./browser-safe.review"

// Host-independent: both folder styles are given explicitly, so these run the
// same on Linux, macOS and Windows.
const windows = { projectRoots: ["C:\\work\\repo"], home: "C:\\Users\\sh" }
const posix = { projectRoots: ["/work/repo"], home: "/Users/sh" }

test("Windows drive paths in either slash style map to project, home or last part", () => {
  const operator = createBrowserSafe({ audience: "operator", ...windows })
  const pub = createBrowserSafe({ audience: "public", ...windows })
  const text =
    "edit C:\\work\\repo\\src\\a.ts, c:/Users/sh/private-notes/plan.md and C:\\Windows\\System32\\drivers\\etc\\hosts"
  expect(operator.text(text)).toBe("edit src/a.ts, ~/private-notes/plan.md and …/hosts")
  expect(pub.text(text)).toBe("edit src/a.ts, ~/…/plan.md and …/hosts")
  expect(operator.text("root C:\\ and D:/")).toBe("root … and …")
  // Drive paths compare without regard to case, as Windows does.
  expect(operator.text("C:\\USERS\\SH\\notes.md")).toBe("~/notes.md")
})

test("UNC network shares in either slash style never keep server, share or folders", () => {
  for (const audience of ["operator", "public"] as const) {
    const safe = createBrowserSafe({ audience, ...windows })
    for (const share of ["\\\\fileserver\\finance\\q4\\report.xlsx", "//fileserver/finance/q4/report.xlsx"]) {
      const shown = safe.text(`copy ${share} now`)
      expect(shown).toBe("copy …/report.xlsx now")
      expect(shown).not.toContain("fileserver")
      expect(shown).not.toContain("finance")
    }
  }
})

test("POSIX paths, macOS /private aliases and URLs", () => {
  const operator = createBrowserSafe({ audience: "operator", ...posix })
  expect(operator.text("edit /work/repo/src/a.ts and /private/work/repo/b.ts")).toBe("edit src/a.ts and b.ts")
  expect(operator.text("read /Users/sh/.aws/credentials and /etc/hosts")).toBe("read ~/.aws/credentials and …/hosts")
  expect(operator.text("see https://example.com/a/b and a/b/c")).toBe("see https://example.com/a/b and a/b/c")
  expect(operator.text("file:///Users/sh/x.js")).toBe("~/x.js")
})

test("a secret named in one field is removed from every field", () => {
  const safe = createBrowserSafe({ audience: "operator", ...posix, env: {} })
  const response = safe.deep({
    title: "Review fixture token=TITLE_CANARY",
    detail: "/fixture/TITLE_CANARY/*",
    nested: [{ note: "repeat TITLE_CANARY here" }],
  })
  expect(JSON.stringify(response)).not.toContain("TITLE_CANARY")
  expect(response.detail).toBe("…/fixture/[REDACTED]/*")
})
