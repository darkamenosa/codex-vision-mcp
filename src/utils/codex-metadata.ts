import { execFileSync } from "node:child_process";
import os from "node:os";
import {
  DEFAULT_CODEX_USER_AGENT_VERSION
} from "../constants.js";

function sanitizeUserAgentPart(value: unknown, fallback = "unknown"): string {
  const text = String(value ?? "").trim();
  if (!text) {
    return fallback;
  }
  return [...text]
    .map((char) => {
      const code = char.charCodeAt(0);
      return code >= 0x20 && code <= 0x7e ? char : "_";
    })
    .join("");
}

function macOsProductVersion(): string {
  try {
    return execFileSync("sw_vers", ["-productVersion"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000
    }).trim();
  } catch {
    return os.release();
  }
}

function codexOsInfo(): string {
  if (process.platform === "darwin") {
    return `Mac OS ${macOsProductVersion()}`;
  }
  if (process.platform === "win32") {
    return `Windows ${os.release()}`;
  }
  if (process.platform === "linux") {
    return `Linux ${os.release()}`;
  }
  return `${process.platform} ${os.release()}`;
}

function terminalUserAgent(): string {
  const termProgram = process.env.TERM_PROGRAM?.trim();
  if (termProgram) {
    const version = process.env.TERM_PROGRAM_VERSION?.trim();
    return sanitizeUserAgentPart(version ? `${termProgram}/${version}` : termProgram);
  }

  return sanitizeUserAgentPart(process.env.TERM?.trim() || "unknown");
}

function codexUserAgentVersion(): string {
  const explicit = process.env.CODEX_VISION_CODEX_VERSION?.trim();
  if (explicit) {
    return sanitizeUserAgentPart(explicit, DEFAULT_CODEX_USER_AGENT_VERSION);
  }

  try {
    const output = execFileSync("codex", ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000
    }).trim();
    const match = output.match(/\b(?:codex-cli|codex)\s+([^\s]+)/i);
    if (match?.[1]) {
      return sanitizeUserAgentPart(match[1], DEFAULT_CODEX_USER_AGENT_VERSION);
    }
  } catch {
    // Fall through to the default observed Codex CLI user-agent version.
  }

  return DEFAULT_CODEX_USER_AGENT_VERSION;
}

export function codexUserAgent(): string {
  const platform = `${codexOsInfo()}; ${os.arch()}`;
  return sanitizeUserAgentPart(
    `codex_cli_rs/${codexUserAgentVersion()} (${platform}) ${terminalUserAgent()}`,
    "codex_cli_rs"
  );
}
