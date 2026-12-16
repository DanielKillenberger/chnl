// Agent bridge for live secret links (.flow/specs/live-secret-exchange.md, R15 and R17):
// a Shield block caused by a secret points to https://chnl.dev/s, a bare secret link is not a
// finding, and a real secret is still blocked.

import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { checkCliOutbound } from "../src/cli.js";
import { scanSecrets, SECRET_LINK_HINT } from "../src/dlp.js";
import { GUEST_ERROR_MESSAGES } from "../src/guest.js";
import { ChannelPeer } from "../src/index.js";
import { choose, createLocalMockRelay, startAgent } from "./harness.js";

const OPENAI_CANARY = ["sk-proj-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4"].join("");
const base64url = (bytes: number) => randomBytes(bytes).toString("base64url");
const secretLink = () => `https://chnl.dev/s/${base64url(12)}#${base64url(32)}`;

describe("live secret links: Shield and the bare link", () => {
  it("lets a bare secret link through, alone or in a sentence", () => {
    for (let i = 0; i < 2000; i++) {
      const link = secretLink();
      expect(link).toMatch(/^https:\/\/chnl\.dev\/s\/[A-Za-z0-9_-]{16}#[A-Za-z0-9_-]{43}$/);
      const scan = scanSecrets(i % 2 === 0 ? link : `Dana sent you this, open it in your browser: ${link}`);
      expect(scan.detected, link).toBe(false);
    }
  });

  it("still detects a real secret next to a link, and one dressed up as a link's key", () => {
    const link = secretLink();
    expect(scanSecrets(`${link} and the key is ${OPENAI_CANARY}`).detected).toBe(true);
    expect(scanSecrets(`https://chnl.dev/s/${base64url(12)}#${OPENAI_CANARY}`).detected).toBe(true);
    expect(scanSecrets(`postgres://app:hunter2hunter2@db.internal:5432/prod ${link}`).detected).toBe(true);
    expect(scanSecrets(`API_TOKEN=${base64url(30)}\n${link}`).detected).toBe(true);
  });

  it("uses one fixed hint that carries nothing from the blocked text", () => {
    expect(SECRET_LINK_HINT).toContain("https://chnl.dev/s");
    expect(SECRET_LINK_HINT).toMatch(/^[\x20-\x7e]+$/);
    expect(scanSecrets(SECRET_LINK_HINT).detected).toBe(false);
    expect(GUEST_ERROR_MESSAGES.secret_detected.endsWith(SECRET_LINK_HINT)).toBe(true);
  });
});

describe("live secret links: the hint on a one-shot CLI send", () => {
  it("adds the hint to a secret block and to nothing else", () => {
    const blocked = checkCliOutbound(`token ${OPENAI_CANARY}`, false, "standard");
    expect(blocked).toMatchObject({ ok: false, payload: { blocked: true, reason: "secret_detected", secret_link_hint: SECRET_LINK_HINT } });
    expect(JSON.stringify(blocked)).not.toContain(OPENAI_CANARY);

    const strictSecret = checkCliOutbound(`token ${OPENAI_CANARY}`, false, "strict");
    expect(strictSecret).toMatchObject({ ok: false, payload: { reason: "secret_detected", secret_link_hint: SECRET_LINK_HINT } });

    for (const other of [
      checkCliOutbound(`token ${OPENAI_CANARY}`, true, "standard"),
      checkCliOutbound(`token ${OPENAI_CANARY}`, true, "strict"),
      checkCliOutbound("nothing to see", false, "standard"),
      checkCliOutbound("nothing to see", false, "strict"),
      checkCliOutbound("x".repeat(200_000), false, "standard"),
      checkCliOutbound(secretLink(), false, "standard"),
    ]) {
      expect(JSON.stringify(other)).not.toContain("secret_link_hint");
    }
    expect(checkCliOutbound(secretLink(), false, "standard").ok).toBe(true);
  });
});

describe("live secret links: the hint on MCP results", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await Promise.resolve(cleanups.pop()!()).catch(() => {});
    }
  });

  type Result = Record<string, unknown>;

  async function scene(options: Parameters<typeof startAgent>[0] = {}) {
    const relay = await createLocalMockRelay();
    const agent = await startAgent({ relayUrl: relay.origin, ...options });
    const open = await agent.call<{ channel_id: string; url: string }>("channel_open", {});
    const peer = await ChannelPeer.join({ url: open.url, mode: "relay" });
    cleanups.push(() => agent.close(), () => peer.close().catch(() => {}), () => relay.close());
    await agent.call("channel_recv", { channel_id: open.channel_id, timeout_seconds: 5, return_on_peer_join: true });
    const arrived = (): string[] => peer.drainUnread().map((m) => m.text);
    const send = (args: Record<string, unknown>) => agent.call<Result>("channel_send", { channel_id: open.channel_id, ...args });
    return { agent, relay, arrived, send };
  }

  const hinted = (res: Result, reason: string) => {
    expect(res).toMatchObject({ blocked: true, reason, secret_link_hint: SECRET_LINK_HINT });
    expect(JSON.stringify(res)).not.toContain(OPENAI_CANARY);
  };
  const unhinted = (res: Result) => expect(JSON.stringify(res)).not.toContain("secret_link_hint");

  it("points to chnl.dev/s on every blocked send of a draft with a secret, and sends nothing", async () => {
    const s = await scene();
    const message = `use ${OPENAI_CANARY} for the deploy`;

    s.agent.respond(() => ({ action: "decline" }));
    hinted(await s.send({ message }), "secret_detected");

    s.agent.respond(() => ({ action: "cancel" }));
    hinted(await s.send({ message }), "secret_detected");

    s.agent.respond(choose("cancel"));
    hinted(await s.send({ message }), "secret_detected");

    s.agent.respond(choose("approve_redacted"));
    hinted(await s.send({ message: `${message} ${"pad ".repeat(600)}` }), "review_too_large");

    expect(s.arrived()).toEqual([]);
    expect(Buffer.concat(s.relay.frames).includes(Buffer.from(OPENAI_CANARY))).toBe(false);
  });

  it("points to chnl.dev/s when the client cannot ask the human at all", async () => {
    const s = await scene({ elicitation: false });
    const res = await s.send({ message: `use ${OPENAI_CANARY} for the deploy` });
    hinted(res, "secret_detected");
    expect(res.hint).toBe("Re-send with redact: true or use an MCP client that supports elicitation.");
    expect(s.arrived()).toEqual([]);

    // A clean message that only needs a review is blocked for another reason and carries no hint.
    const review = await s.send({ message: "nothing secret here", review: true });
    expect(review).toMatchObject({ blocked: true, reason: "elicitation_unsupported" });
    unhinted(review);
  });

  it("adds no hint to a send that goes out, a clean review that is cancelled, or a metadata block", async () => {
    const s = await scene();
    const message = `use ${OPENAI_CANARY} for the deploy`;

    const redacted = await s.send({ message, redact: true });
    expect(redacted).toMatchObject({ delivered: true, redacted: true });
    unhinted(redacted);

    s.agent.respond(choose("approve_redacted"));
    const approved = await s.send({ message });
    expect(approved).toMatchObject({ delivered: true });
    unhinted(approved);

    s.agent.respond(choose("cancel"));
    const cancelledReview = await s.send({ message: "nothing secret here", review: true });
    expect(cancelledReview).toMatchObject({ blocked: true });
    unhinted(cancelledReview);

    // The human can pass a bare secret link through an agent; Shield does not stop it.
    const link = secretLink();
    expect(await s.send({ message: link })).toMatchObject({ delivered: true });

    const arrived = s.arrived();
    expect(arrived).toHaveLength(3);
    expect(arrived.join("\n")).not.toContain(OPENAI_CANARY);
    expect(arrived[2]).toBe(link);

    const purpose = await s.agent.call<Result>("channel_open", { purpose: `deploy with ${OPENAI_CANARY}` });
    expect(purpose).toMatchObject({ blocked: true, reason: "secret_detected", field: "purpose" });
    unhinted(purpose);
  });

  it("points to chnl.dev/s when an initial_message carries a secret", async () => {
    const relay = await createLocalMockRelay();
    const agent = await startAgent({ relayUrl: relay.origin, elicitation: false });
    cleanups.push(() => agent.close(), () => relay.close());
    const res = await agent.call<Result>("channel_open", { initial_message: `first use ${OPENAI_CANARY}` });
    hinted(res, "secret_detected");
    expect(relay.http.join("\n")).not.toContain(OPENAI_CANARY);
  });
});
