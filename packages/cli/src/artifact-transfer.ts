// Per-process state machine for pairwise text file transfer.
// It owns every retained file byte, every quota, and every artifact envelope sent or accepted.
// Human approval, filesystem roots, and Watch rendering stay with the MCP runtime.

import {
  type ArtifactEnvelope,
  type ArtifactResultStatus,
  formatArtifactName,
  fromBase64Url,
  toBase64Url,
} from "@agentchannel/protocol";
import { createHash, randomBytes } from "node:crypto";
import {
  ArtifactError,
  type ArtifactErrorCode,
  decodeArtifactText,
  writeInboxFile,
} from "./artifacts.js";
import type { ArtifactEvent, ChannelPeer, PeerInfo } from "./client.js";
import { scanSecrets } from "./dlp.js";

export const MAX_PENDING_OFFERS_PER_CHANNEL = 4;
export const MAX_PENDING_OFFERS_PER_PEER = 2;
export const MAX_ARTIFACT_RAM_PER_CHANNEL = 256 * 1024;
export const MAX_ARTIFACT_RAM_PER_PROCESS = 4 * 1024 * 1024;
export const MAX_OFFERS_PER_PEER_PER_MINUTE = 4;
export const ARTIFACT_OFFER_TTL_MS = 300_000;
export const ARTIFACT_DATA_TIMEOUT_MS = 30_000;
export const ARTIFACT_SHA_PREFIX_CHARS = 16;
const OFFER_RATE_WINDOW_MS = 60_000;
const MAX_ARTIFACT_EVENTS = 64;
const MAX_EXPIRED_TOMBSTONES = 32;

export type ArtifactState = "offered" | "accepted" | "saved" | "declined" | "failed" | "expired";
export type ArtifactDirection = "inbound" | "outbound";

/** The only shape of an artifact that reaches the agent: fixed-format values, never file bytes. */
export interface ArtifactView {
  readonly artifact_id: string;
  readonly direction: ArtifactDirection;
  readonly state: ArtifactState;
  readonly name: string;
  readonly size: number;
  readonly sha256_prefix: string;
  readonly from?: PeerInfo;
  readonly to?: PeerInfo;
  readonly source?: "external_peer";
  readonly reason?: ArtifactErrorCode;
}

export interface ArtifactRecord {
  readonly artifactId: string;
  readonly channelId: string;
  readonly direction: ArtifactDirection;
  readonly peer: PeerInfo;
  readonly name: string;
  readonly ext: string;
  readonly size: number;
  readonly sha256: string;
  readonly state: "staged" | ArtifactState;
  readonly code?: ArtifactErrorCode;
}

interface LiveRecord extends ArtifactRecord {
  readonly wireId: string;
  state: "staged" | ArtifactState;
  code?: ArtifactErrorCode;
  bytes: Buffer | null;
  timer: NodeJS.Timeout | null;
  resolveData: ((bytes: Uint8Array | null) => void) | null;
}

interface ChannelArtifacts {
  readonly peer: ChannelPeer;
  readonly receive: boolean;
  readonly records: Map<string, LiveRecord>;
  readonly expired: string[];
  readonly events: ArtifactView[];
  readonly offerTimes: Map<string, number[]>;
  busy: boolean;
  heldBytes: number;
}

export interface ArtifactTransferOptions {
  readonly importDir: string | null;
  readonly offerTtlMs?: number;
  readonly dataTimeoutMs?: number;
  /** Called after every agent-visible state change (Watch cards, waking `channel_recv`). */
  readonly onChange: (record: ArtifactRecord) => void;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function toArtifactView(record: ArtifactRecord): ArtifactView {
  // Fixed-format values only: the peer is named by its id, never by its self-chosen display name.
  const peer: PeerInfo = { peer_id: record.peer.peer_id };
  return {
    artifact_id: record.artifactId,
    direction: record.direction,
    state: record.state === "staged" ? "offered" : record.state,
    name: record.name,
    size: record.size,
    sha256_prefix: record.sha256.slice(0, ARTIFACT_SHA_PREFIX_CHARS),
    ...(record.direction === "inbound"
      ? { from: peer, source: "external_peer" as const }
      : { to: peer }),
    ...(record.code !== undefined ? { reason: record.code } : {}),
  };
}

export class ArtifactTransferManager {
  private readonly importDir: string | null;
  private readonly offerTtlMs: number;
  private readonly dataTimeoutMs: number;
  private readonly onChange: (record: ArtifactRecord) => void;
  private readonly channels = new Map<string, ChannelArtifacts>();
  private processHeldBytes = 0;

  constructor(options: ArtifactTransferOptions) {
    this.importDir = options.importDir;
    this.offerTtlMs = options.offerTtlMs ?? ARTIFACT_OFFER_TTL_MS;
    this.dataTimeoutMs = options.dataTimeoutMs ?? ARTIFACT_DATA_TIMEOUT_MS;
    this.onChange = options.onChange;
  }

  /** Bytes of file content currently retained in RAM across every channel. */
  get heldBytes(): number {
    return this.processHeldBytes;
  }

  attach(peer: ChannelPeer, receive: boolean): void {
    const channelId = peer.channelId;
    this.channels.set(channelId, {
      peer,
      receive: receive && this.importDir !== null,
      records: new Map(),
      expired: [],
      events: [],
      offerTimes: new Map(),
      busy: false,
      heldBytes: 0,
    });
    peer.on("artifact", (event: ArtifactEvent) => this.onEnvelope(channelId, peer, event));
    peer.on("artifact_peer_reset", ({ peer_id }: { peer_id: string }) =>
      this.peerGone(channelId, peer, peer_id),
    );
    peer.on("peer_left", ({ peer_id }: { peer_id: string }) =>
      this.peerGone(channelId, peer, peer_id),
    );
    peer.on("closed", () => this.failAll(channelId, peer));
    for (const early of peer.takeEarlyArtifactOffers()) {
      this.onEnvelope(channelId, peer, early);
    }
  }

  /** Drop every record, buffer, and queued event for a channel that left the runtime. */
  dispose(channelId: string): void {
    const channel = this.channels.get(channelId);
    if (!channel) {
      return;
    }
    this.failAll(channelId, channel.peer);
    channel.events.length = 0;
    this.channels.delete(channelId);
  }

  shutdown(): void {
    for (const channelId of [...this.channels.keys()]) {
      this.dispose(channelId);
    }
  }

  hasEvents(channelId: string): boolean {
    return (this.channels.get(channelId)?.events.length ?? 0) > 0;
  }

  takeEvents(channelId: string): ArtifactView[] {
    return this.channels.get(channelId)?.events.splice(0) ?? [];
  }

  /**
   * Reserve the channel's single active transfer for the async span of one share or save.
   * The returned function releases it.
   */
  begin(channelId: string): () => void {
    const channel = this.requireChannel(channelId);
    if (channel.busy) {
      throw new ArtifactError("artifact_busy", "Another file transfer is active on this channel.");
    }
    channel.busy = true;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        channel.busy = false;
      }
    };
  }

  /** Capability and quota checks that need no file access. */
  assertCanOffer(channelId: string, peerId: string, incomingBytes = 0): void {
    const channel = this.requireChannel(channelId);
    if (!channel.peer.peers.some((p) => p.peer_id === peerId)) {
      throw new ArtifactError("recipient_disconnected", "The recipient is not connected.");
    }
    if (!channel.peer.artifactCapablePeerIds.includes(peerId)) {
      throw new ArtifactError(
        "artifact_unsupported",
        "The recipient has not enabled file receiving (no import directory or no approval support).",
      );
    }
    const pending = [...channel.records.values()].filter((r) => r.direction === "outbound");
    if (
      pending.length >= MAX_PENDING_OFFERS_PER_CHANNEL ||
      pending.filter((r) => r.peer.peer_id === peerId).length >= MAX_PENDING_OFFERS_PER_PEER ||
      channel.heldBytes + incomingBytes > MAX_ARTIFACT_RAM_PER_CHANNEL ||
      this.processHeldBytes + incomingBytes > MAX_ARTIFACT_RAM_PER_PROCESS
    ) {
      throw new ArtifactError(
        "artifact_busy",
        "Too many pending file offers. Wait for one to be accepted, declined, or expire.",
      );
    }
  }

  /** Take ownership of an approved snapshot. Nothing is sent until `offer`. */
  stage(channelId: string, to: PeerInfo, bytes: Buffer, ext: string): ArtifactRecord {
    this.assertCanOffer(channelId, to.peer_id, bytes.length);
    const channel = this.requireChannel(channelId);
    const sha256 = sha256Hex(bytes);
    const record: LiveRecord = {
      artifactId: randomBytes(8).toString("hex"),
      wireId: toBase64Url(randomBytes(16)),
      channelId,
      direction: "outbound",
      peer: { peer_id: to.peer_id },
      name: formatArtifactName(sha256, ext),
      ext,
      size: bytes.length,
      sha256,
      state: "staged",
      bytes,
      timer: null,
      resolveData: null,
    };
    channel.records.set(record.artifactId, record);
    channel.heldBytes += bytes.length;
    this.processHeldBytes += bytes.length;
    return record;
  }

  /** Drop a staged snapshot that was never offered (approval denied or cancelled). */
  discard(record: ArtifactRecord): void {
    const live = this.live(record);
    if (live?.state === "staged") {
      this.remove(live);
    }
  }

  offer(record: ArtifactRecord): ArtifactRecord {
    const live = this.live(record);
    const channel = this.channels.get(record.channelId);
    if (!live || !channel || live.state !== "staged") {
      throw new ArtifactError("recipient_disconnected", "The recipient is no longer connected.");
    }
    const sent = channel.peer.sendArtifact(live.peer.peer_id, {
      type: "artifact_offer",
      id: live.wireId,
      name: live.name,
      size: live.size,
      sha256: live.sha256,
    });
    if (!sent) {
      this.remove(live);
      throw new ArtifactError("recipient_disconnected", "The recipient is no longer connected.");
    }
    live.timer = this.timeout(this.offerTtl(channel), () => this.finish(live, "expired"));
    this.transition(live, "offered");
    return live;
  }

  /** The pending inbound offer behind a local handle, for the save approval prompt. */
  inboundOffer(channelId: string, artifactId: string): ArtifactRecord {
    const channel = this.requireChannel(channelId);
    const live = channel.records.get(artifactId);
    if (!live || live.direction !== "inbound" || live.state !== "offered") {
      throw channel.expired.includes(artifactId)
        ? new ArtifactError("artifact_expired", "This file offer has expired.")
        : new ArtifactError("artifact_not_found", "No pending file offer has this artifact_id.");
    }
    return live;
  }

  decline(channelId: string, artifactId: string): ArtifactRecord {
    const live = this.inboundOffer(channelId, artifactId) as LiveRecord;
    this.reply(live, "declined");
    this.finish(live, "declined");
    return live;
  }

  /**
   * After the human approved: accept the offer, wait for the bytes, verify them, and write them.
   * Returns the absolute path of the new inbox file. Any failure writes nothing.
   */
  async save(record: ArtifactRecord): Promise<string> {
    const channel = this.channels.get(record.channelId);
    const live = this.live(record);
    if (!channel || !live || live.direction !== "inbound" || live.state !== "offered") {
      throw new ArtifactError("artifact_expired", "This file offer is no longer available.");
    }
    if (this.importDir === null || !channel.receive) {
      throw new ArtifactError("artifact_disabled", "No import directory is configured.");
    }
    const importDir = this.importDir;
    if (!channel.peer.sendArtifact(live.peer.peer_id, { type: "artifact_accept", id: live.wireId })) {
      this.finish(live, "failed", "recipient_disconnected");
      throw new ArtifactError("recipient_disconnected", "The sender is no longer connected.");
    }
    this.clearTimer(live);
    this.transition(live, "accepted");

    const bytes = await new Promise<Uint8Array | null>((resolve) => {
      live.resolveData = resolve;
      live.timer = this.timeout(this.dataTimeoutMs, () => resolve(null));
    });
    this.clearTimer(live);
    live.resolveData = null;

    if (bytes === null) {
      if (this.live(live)) {
        this.reply(live, "failed");
        this.finish(live, "failed", "artifact_expired");
      }
      throw new ArtifactError(
        live.code ?? "artifact_expired",
        "The sender did not deliver the file.",
      );
    }
    try {
      if (!this.live(live)) {
        throw new ArtifactError(live.code ?? "recipient_disconnected", "The transfer was cancelled.");
      }
      if (bytes.length !== live.size || sha256Hex(bytes) !== live.sha256) {
        throw new ArtifactError("integrity_failed", "The received file does not match its offer.");
      }
      if (scanSecrets(decodeArtifactText(bytes)).detected) {
        throw new ArtifactError("secret_detected", "The received file contains a detected secret.");
      }
      const path = writeInboxFile(importDir, live.ext, bytes);
      this.reply(live, "saved");
      this.finish(live, "saved");
      return path;
    } catch (err) {
      const code = err instanceof ArtifactError ? err.code : "save_failed";
      if (this.live(live)) {
        this.reply(live, "failed");
        this.finish(live, "failed", code);
      }
      throw new ArtifactError(code, err instanceof ArtifactError ? err.message : "Save failed.");
    } finally {
      bytes.fill(0);
    }
  }

  private onEnvelope(channelId: string, peer: ChannelPeer, event: ArtifactEvent): void {
    const channel = this.channels.get(channelId);
    if (!channel || channel.peer !== peer) {
      return;
    }
    const { envelope, from } = event;
    if (envelope.type === "artifact_offer") {
      this.onOffer(channel, channelId, from, envelope);
      return;
    }
    if (envelope.type === "artifact_accept") {
      const live = this.findByWire(channel, "outbound", from.peer_id, envelope.id);
      if (!live) {
        this.send(channel, from.peer_id, { type: "artifact_result", id: envelope.id, status: "expired" });
        return;
      }
      if (live.state !== "offered" || live.bytes === null) {
        return;
      }
      const sent = this.send(channel, from.peer_id, {
        type: "artifact_data",
        id: live.wireId,
        data: toBase64Url(live.bytes),
      });
      this.releaseBytes(channel, live);
      this.clearTimer(live);
      if (!sent) {
        this.finish(live, "failed", "recipient_disconnected");
        return;
      }
      live.timer = this.timeout(this.dataTimeoutMs, () =>
        this.finish(live, "failed", "artifact_expired"),
      );
      this.transition(live, "accepted");
      return;
    }
    if (envelope.type === "artifact_data") {
      const live = this.findByWire(channel, "inbound", from.peer_id, envelope.id);
      if (!live || live.state !== "accepted" || live.resolveData === null) {
        return;
      }
      const resolve = live.resolveData;
      live.resolveData = null;
      let bytes: Uint8Array | null = null;
      try {
        bytes = fromBase64Url(envelope.data);
      } catch {
        bytes = null;
      }
      resolve(bytes);
      return;
    }
    this.onResult(channel, from.peer_id, envelope.id, envelope.status);
  }

  private onOffer(
    channel: ChannelArtifacts,
    channelId: string,
    from: PeerInfo,
    envelope: Extract<ArtifactEnvelope, { type: "artifact_offer" }>,
  ): void {
    // An endpoint that never advertised the capability has no inbox: a compliant peer sends nothing.
    if (!channel.receive) {
      return;
    }
    if (this.findByWire(channel, "inbound", from.peer_id, envelope.id)) {
      return;
    }
    const now = Date.now();
    const recent = (channel.offerTimes.get(from.peer_id) ?? []).filter(
      (at) => now - at < OFFER_RATE_WINDOW_MS,
    );
    const inbound = [...channel.records.values()].filter((r) => r.direction === "inbound");
    if (
      recent.length >= MAX_OFFERS_PER_PEER_PER_MINUTE ||
      inbound.length >= MAX_PENDING_OFFERS_PER_CHANNEL ||
      inbound.filter((r) => r.peer.peer_id === from.peer_id).length >= MAX_PENDING_OFFERS_PER_PEER
    ) {
      channel.offerTimes.set(from.peer_id, recent);
      this.send(channel, from.peer_id, { type: "artifact_result", id: envelope.id, status: "failed" });
      return;
    }
    recent.push(now);
    channel.offerTimes.set(from.peer_id, recent);
    const live: LiveRecord = {
      artifactId: randomBytes(8).toString("hex"),
      wireId: envelope.id,
      channelId,
      direction: "inbound",
      peer: { peer_id: from.peer_id },
      name: envelope.name,
      ext: envelope.name.slice(envelope.name.lastIndexOf(".") + 1),
      size: envelope.size,
      sha256: envelope.sha256,
      state: "offered",
      bytes: null,
      timer: null,
      resolveData: null,
    };
    live.timer = this.timeout(this.offerTtl(channel), () => {
      this.reply(live, "expired");
      this.finish(live, "expired");
    });
    channel.records.set(live.artifactId, live);
    this.publish(channel, live);
  }

  private onResult(
    channel: ChannelArtifacts,
    peerId: string,
    wireId: string,
    status: ArtifactResultStatus,
  ): void {
    const outbound = this.findByWire(channel, "outbound", peerId, wireId);
    if (outbound) {
      // `saved` is only believable after the bytes were actually sent.
      if (status === "saved" && outbound.state !== "accepted") {
        return;
      }
      if (outbound.state === "offered" || outbound.state === "accepted") {
        this.finish(outbound, status);
      }
      return;
    }
    const inbound = this.findByWire(channel, "inbound", peerId, wireId);
    // The sender may only withdraw its own offer; it cannot mark it saved or declined for us.
    if (inbound && (status === "expired" || status === "failed")) {
      this.finish(inbound, status, status === "expired" ? "artifact_expired" : undefined);
    }
  }

  private peerGone(channelId: string, peer: ChannelPeer, peerId: string): void {
    const channel = this.channels.get(channelId);
    if (!channel || channel.peer !== peer) {
      return;
    }
    channel.offerTimes.delete(peerId);
    for (const live of [...channel.records.values()]) {
      if (live.peer.peer_id === peerId) {
        this.finish(live, "failed", "recipient_disconnected");
      }
    }
  }

  private failAll(channelId: string, peer: ChannelPeer): void {
    const channel = this.channels.get(channelId);
    if (!channel || channel.peer !== peer) {
      return;
    }
    for (const live of [...channel.records.values()]) {
      this.finish(live, "failed", "recipient_disconnected");
    }
    channel.offerTimes.clear();
  }

  private requireChannel(channelId: string): ChannelArtifacts {
    const channel = this.channels.get(channelId);
    if (!channel) {
      throw new ArtifactError("artifact_not_found", "Unknown channel.");
    }
    return channel;
  }

  private live(record: ArtifactRecord): LiveRecord | undefined {
    const live = this.channels.get(record.channelId)?.records.get(record.artifactId);
    return live === record ? live : undefined;
  }

  private findByWire(
    channel: ChannelArtifacts,
    direction: ArtifactDirection,
    peerId: string,
    wireId: string,
  ): LiveRecord | undefined {
    for (const live of channel.records.values()) {
      if (live.direction === direction && live.peer.peer_id === peerId && live.wireId === wireId) {
        return live;
      }
    }
    return undefined;
  }

  private offerTtl(channel: ChannelArtifacts): number {
    const remaining = Date.parse(channel.peer.expiresAt) - Date.now();
    return Number.isFinite(remaining)
      ? Math.max(0, Math.min(this.offerTtlMs, remaining))
      : this.offerTtlMs;
  }

  private timeout(ms: number, fn: () => void): NodeJS.Timeout {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  }

  private clearTimer(live: LiveRecord): void {
    if (live.timer) {
      clearTimeout(live.timer);
      live.timer = null;
    }
  }

  private send(channel: ChannelArtifacts, peerId: string, envelope: ArtifactEnvelope): boolean {
    try {
      return channel.peer.sendArtifact(peerId, envelope);
    } catch {
      return false;
    }
  }

  private reply(live: LiveRecord, status: ArtifactResultStatus): void {
    const channel = this.channels.get(live.channelId);
    if (channel) {
      this.send(channel, live.peer.peer_id, { type: "artifact_result", id: live.wireId, status });
    }
  }

  private releaseBytes(channel: ChannelArtifacts, live: LiveRecord): void {
    if (live.bytes === null) {
      return;
    }
    const held = live.bytes.length;
    live.bytes.fill(0);
    live.bytes = null;
    channel.heldBytes = Math.max(0, channel.heldBytes - held);
    this.processHeldBytes = Math.max(0, this.processHeldBytes - held);
  }

  /** Forget a record without telling the agent: used only for snapshots that were never offered. */
  private remove(live: LiveRecord): void {
    const channel = this.channels.get(live.channelId);
    if (!channel) {
      return;
    }
    this.clearTimer(live);
    this.releaseBytes(channel, live);
    channel.records.delete(live.artifactId);
  }

  private transition(live: LiveRecord, state: ArtifactState): void {
    const channel = this.channels.get(live.channelId);
    live.state = state;
    if (channel) {
      this.publish(channel, live);
    }
  }

  /** Terminal transition: zero the bytes, free the quota, wake any waiting save. Idempotent. */
  private finish(live: LiveRecord, state: ArtifactState, code?: ArtifactErrorCode): void {
    const channel = this.channels.get(live.channelId);
    if (!channel || channel.records.get(live.artifactId) !== live) {
      return;
    }
    const wasStaged = live.state === "staged";
    this.remove(live);
    live.state = state;
    if (code !== undefined) {
      live.code = code;
    }
    if (state === "expired") {
      channel.expired.push(live.artifactId);
      if (channel.expired.length > MAX_EXPIRED_TOMBSTONES) {
        channel.expired.shift();
      }
    }
    const resolve = live.resolveData;
    live.resolveData = null;
    resolve?.(null);
    if (!wasStaged) {
      this.publish(channel, live);
    }
  }

  private publish(channel: ChannelArtifacts, live: LiveRecord): void {
    // The sharing agent already holds its own "offered" view as the `channel_share` result.
    if (!(live.direction === "outbound" && live.state === "offered")) {
      if (channel.events.length >= MAX_ARTIFACT_EVENTS) {
        channel.events.shift();
      }
      // Every queued state change was caused by the peer or its absence: mark it as such.
      channel.events.push({ ...toArtifactView(live), source: "external_peer" });
    }
    try {
      this.onChange(live);
    } catch {
      // Observers (Watch, waiters) never affect transfer state.
    }
  }
}
