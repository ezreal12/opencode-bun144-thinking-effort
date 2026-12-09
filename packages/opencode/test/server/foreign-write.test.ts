import { expect, test } from "bun:test"
import { isForeignWrite } from "@opencode-ai/server/cors"

const host = "127.0.0.1:4310"

test("writes from another localhost page or website are foreign", () => {
  for (const origin of ["http://127.0.0.1:3000", "http://localhost:5173", "https://example.com", "null"])
    expect(isForeignWrite("POST", origin, host)).toBe(true)
})

test("the server's own page, non-browser clients, listed origins and reads pass", () => {
  expect(isForeignWrite("POST", "http://127.0.0.1:4310", host)).toBe(false)
  expect(isForeignWrite("DELETE", "https://pc.example.ts.net", "pc.example.ts.net")).toBe(false)
  expect(isForeignWrite("POST", undefined, host)).toBe(false)
  expect(isForeignWrite("POST", "oc://renderer", host)).toBe(false)
  expect(isForeignWrite("POST", "http://localhost:3000", host, { cors: ["http://localhost:3000"] })).toBe(false)
  expect(isForeignWrite("GET", "http://localhost:3000", host)).toBe(false)
})
