import { spawn } from "node:child_process";

interface ClipboardCmd {
  bin: string;
  args: string[];
}

function getClipboardCommands(): ClipboardCmd[] {
  if (process.platform === "darwin") {
    return [{ bin: "pbcopy", args: [] }];
  }
  if (process.platform === "win32") {
    return [{ bin: "clip", args: [] }];
  }
  const cmds: ClipboardCmd[] = [];
  if (process.env.WAYLAND_DISPLAY) {
    cmds.push({ bin: "wl-copy", args: [] });
  }
  cmds.push(
    { bin: "xclip", args: ["-selection", "clipboard"] },
    { bin: "xsel", args: ["--clipboard", "--input"] },
  );
  if (!process.env.WAYLAND_DISPLAY) {
    cmds.push({ bin: "wl-copy", args: [] });
  }
  return cmds;
}

function runCopy(cmd: ClipboardCmd, text: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };

    try {
      const child = spawn(cmd.bin, cmd.args, {
        stdio: ["pipe", "ignore", "ignore"],
      });
      const timer = setTimeout(() => {
        child.kill();
        finish(false);
      }, 1500);
      timer.unref();

      child.once("error", () => {
        clearTimeout(timer);
        finish(false);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        finish(code === 0);
      });
      child.stdin.once("error", () => {
        clearTimeout(timer);
        finish(false);
      });
      child.stdin.end(text);
    } catch {
      finish(false);
    }
  });
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (process.env.AGENTCHANNEL_NO_CLIPBOARD === "1") {
    return false;
  }
  for (const cmd of getClipboardCommands()) {
    if (await runCopy(cmd, text)) {
      return true;
    }
  }
  return false;
}
