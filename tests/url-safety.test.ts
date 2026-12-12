import { describe, expect, it } from "vitest";
import { isLoopbackUrl, isNonLoopbackHttpUrl } from "@/lib/url-safety";

describe("url-safety", () => {
  it("accepts loopback hosts across IPv4, localhost, and IPv6", () => {
    expect(isLoopbackUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isLoopbackUrl("http://localhost:11434/v1")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:11434/v1")).toBe(true);
    expect(isLoopbackUrl("https://127.0.0.1:8443/v1")).toBe(true);
    expect(isNonLoopbackHttpUrl("http://127.0.0.1:11434/v1")).toBe(false);
    expect(isNonLoopbackHttpUrl("http://localhost:5001")).toBe(false);
    expect(isNonLoopbackHttpUrl("http://[::1]:11434/v1")).toBe(false);
  });

  it("flags valid non-loopback http(s) endpoints for CSP warning", () => {
    expect(isLoopbackUrl("http://192.168.1.50:11434/v1")).toBe(false);
    expect(isLoopbackUrl("https://ollama.example.com/v1")).toBe(false);
    expect(isLoopbackUrl("http://foo.localhost:11434/v1")).toBe(false);

    expect(isNonLoopbackHttpUrl("http://192.168.1.50:11434/v1")).toBe(true);
    expect(isNonLoopbackHttpUrl("https://ollama.example.com/v1")).toBe(true);
    expect(isNonLoopbackHttpUrl("http://foo.localhost:11434/v1")).toBe(true);
  });

  it("does not trigger non-loopback warning for empty or partially typed URLs", () => {
    expect(isNonLoopbackHttpUrl("")).toBe(false);
    expect(isNonLoopbackHttpUrl("http://")).toBe(false);
    expect(isNonLoopbackHttpUrl("not-a-url")).toBe(false);
    expect(isNonLoopbackHttpUrl("file:///etc/passwd")).toBe(false);
  });
});
