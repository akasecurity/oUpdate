import { expect, test } from "bun:test";
import { ossScanText } from "../scripts/oss-scan.ts";

const rules = (t: string) => ossScanText("f", t).map((f) => f.rule);

test("flags host names, gitea addresses and secrets", () => {
  expect(rules("ssh host-a")).toContain("host-value");
  expect(rules('const h = ["host-a", "host-b"]')).toContain("host-quoted");
  expect(rules("url = foo.example-tailnet.ts.net")).toContain("tailnet-domain");
  expect(rules("git@host-j:org/repo.git")).toContain("gitea-host");
  expect(rules("-----BEGIN OPENSSH PRIVATE KEY-----")).toContain("private-key");
  expect(rules(`t = "ghp_${"a".repeat(36)}"`)).toContain("github-token");
  expect(rules("mail me@gmail.com")).toContain("email");
});

test("leaves ordinary words, placeholders and reserved emails alone", () => {
  expect(rules("no brew on this host: nothing to check")).toEqual([]);
  expect(rules('x ?? "host-k"')).toEqual([]);
  expect(rules('apiKey = "your-key-goes-here-1234"')).toEqual([]);
  expect(rules("me@example.com")).toEqual([]);
});
