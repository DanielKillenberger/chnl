import { type DlpFinding, scanSecrets } from "./dlp.js";
import { sanitizeInboundText } from "./hygiene.js";

export type GuardMode = "standard" | "strict";
export type GuardDirection = "outbound" | "inbound";
export type GuardAction = "allow" | "hold" | "redact" | "block";

export interface GuardEvaluationInput {
  readonly channelId: string;
  readonly direction: GuardDirection;
  readonly text: string;
  readonly mode: GuardMode;
  readonly sender?: string;
  readonly to?: string;
  readonly redactRequested?: boolean;
  readonly watchActive?: boolean;
}

export interface GuardDecision {
  readonly action: GuardAction;
  readonly reason?: string;
  /** Sanitized (inbound) or redacted (outbound) text when modified by the evaluator. */
  readonly text: string;
  readonly findings: readonly DlpFinding[];
  readonly sanitized_hidden_chars?: number;
  readonly redacted_preview?: string;
  readonly evaluator: string;
}

/**
 * Extensible local guard evaluator contract.
 * Layer 1 (hygiene) + Layer 2 (DLP) + Layer 4 (strict Watch UI gate) ship in DefaultLocalGuardEvaluator;
 * a future Layer 3 "auto" local ML classifier implements this same interface with zero runtime rewrite.
 */
export interface GuardEvaluator {
  readonly name: string;
  evaluate(input: GuardEvaluationInput): Promise<GuardDecision> | GuardDecision;
}

export class DefaultLocalGuardEvaluator implements GuardEvaluator {
  readonly name = "local-dlp-hygiene-v1";

  evaluate(input: GuardEvaluationInput): GuardDecision {
    if (input.direction === "inbound") {
      const hygiene = sanitizeInboundText(input.text);
      const hidden = hygiene.sanitized_hidden_chars > 0 ? hygiene.sanitized_hidden_chars : undefined;
      if (input.mode === "strict") {
        return {
          action: input.watchActive ? "hold" : "block",
          reason: input.watchActive ? "strict_approval_required" : "strict_watch_unavailable",
          text: hygiene.text,
          findings: [],
          ...(hidden !== undefined ? { sanitized_hidden_chars: hidden } : {}),
          evaluator: this.name,
        };
      }
      return {
        action: "allow",
        text: hygiene.text,
        findings: [],
        ...(hidden !== undefined ? { sanitized_hidden_chars: hidden } : {}),
        evaluator: this.name,
      };
    }

    // Outbound evaluation (strictly before encryption!)
    const dlp = scanSecrets(input.text);

    if (input.mode === "strict") {
      const preparedText = input.redactRequested && dlp.detected ? dlp.redacted_preview : input.text;
      if (!input.watchActive) {
        return {
          action: "block",
          reason: dlp.detected && !input.redactRequested ? "secret_detected" : "strict_watch_unavailable",
          text: preparedText,
          findings: dlp.findings,
          ...(dlp.detected ? { redacted_preview: dlp.redacted_preview } : {}),
          evaluator: this.name,
        };
      }
      return {
        action: "hold",
        reason: dlp.detected ? "secret_detected" : "strict_approval_required",
        text: preparedText,
        findings: dlp.findings,
        ...(dlp.detected ? { redacted_preview: dlp.redacted_preview } : {}),
        evaluator: this.name,
      };
    }

    // Standard mode outbound
    if (!dlp.detected) {
      return {
        action: "allow",
        text: input.text,
        findings: [],
        evaluator: this.name,
      };
    }

    if (input.redactRequested) {
      return {
        action: "redact",
        reason: "secret_detected",
        text: dlp.redacted_preview,
        findings: dlp.findings,
        redacted_preview: dlp.redacted_preview,
        evaluator: this.name,
      };
    }

    if (input.watchActive) {
      return {
        action: "hold",
        reason: "secret_detected",
        text: input.text,
        findings: dlp.findings,
        redacted_preview: dlp.redacted_preview,
        evaluator: this.name,
      };
    }

    return {
      action: "block",
      reason: "secret_detected",
      text: input.text,
      findings: dlp.findings,
      redacted_preview: dlp.redacted_preview,
      evaluator: this.name,
    };
  }
}

export const defaultGuardEvaluator: GuardEvaluator = new DefaultLocalGuardEvaluator();
