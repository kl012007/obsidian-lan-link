import jsQR from "jsqr";
import { App, Modal, Notice, Setting } from "obsidian";
import qrcode from "qrcode-generator";

export const PROTOCOL = "lan-link";
export const toLink = (code: string) => `obsidian://${PROTOCOL}?c=${code}`;

/** Shows a code as a QR, with a way to read the other device's code when one is expected. */
export class CodeModal extends Modal {
  constructor(
    app: App,
    private opts: { title: string; steps: string[]; code: string; onScan?: () => void; onDismiss: () => void }
  ) {
    super(app);
  }

  onOpen(): void {
    const { title, steps, code, onScan } = this.opts;
    this.modalEl.addClass("lan-link-modal");
    this.setTitle(title);
    const list = this.contentEl.createEl("ol");
    steps.forEach((s) => list.createEl("li", { text: s }));
    const link = toLink(code);
    drawQr(this.contentEl.createEl("canvas", { cls: "lan-link-qr" }), link);
    const row = new Setting(this.contentEl);
    row.addButton((b) =>
      b.setButtonText("Copy code").onClick(async () => {
        await navigator.clipboard.writeText(link);
        new Notice("Code copied");
      })
    );
    if (onScan) row.addButton((b) => b.setButtonText("Scan reply").setCta().onClick(onScan));
  }

  onClose(): void {
    this.contentEl.empty();
    this.opts.onDismiss();
  }
}

/** Reads a code from live video, a photo, or pasted text.
 * Obsidian for Android has no camera permission, so live video never works there.
 * A photo does, because the phone's own camera app takes it. */
export class ScanModal extends Modal {
  private stream: MediaStream | null = null;
  private done = false;

  constructor(app: App, private onCode: (code: string) => void) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("lan-link-modal");
    this.setTitle("Scan the other device's code");
    const video = this.contentEl.createEl("video", { cls: "lan-link-video" });
    const status = this.contentEl.createEl("p", { text: "Starting camera…", cls: "setting-item-description" });
    const photo = this.contentEl.createEl("input", { type: "file" });
    photo.accept = "image/*";
    photo.setAttribute("capture", "environment");
    photo.hide();
    photo.addEventListener("change", async () => {
      const file = photo.files?.[0];
      photo.value = ""; // so the same picture can be chosen again
      if (!file) return;
      status.setText("Reading the photo…");
      const code = await readPhoto(file).catch(() => null);
      if (code) this.finish(code);
      else status.setText("No LAN Link code found in that photo. Fill most of the picture with the code, hold steady and try again.");
    });
    let pasted = "";
    new Setting(this.contentEl).addButton((b) =>
      b.setButtonText("Take photo of code").setCta().onClick(() => photo.click())
    );
    new Setting(this.contentEl)
      .addText((t) => t.setPlaceholder("Or paste the code").onChange((v) => (pasted = v)))
      .addButton((b) => b.setButtonText("Connect").onClick(() => pasted.trim() && this.finish(pasted)));
    void this.scan(video, status);
  }

  onClose(): void {
    this.done = true;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.contentEl.empty();
  }

  private finish(code: string): void {
    if (this.done) return;
    this.close();
    this.onCode(code);
  }

  private async scan(video: HTMLVideoElement, status: HTMLElement): Promise<void> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
      if (this.done) return stream.getTracks().forEach((t) => t.stop());
      this.stream = stream;
      video.muted = true;
      video.setAttribute("playsinline", "");
      video.srcObject = stream;
      await video.play();
    } catch {
      video.hide();
      status.setText(
        "Take a photo of the code on the other device."
      );
      return;
    }
    status.setText("Point the camera at the code.");
    const canvas = createEl("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const tick = () => {
      if (this.done || !ctx) return;
      if (video.videoWidth) {
        const code = readFrame(ctx, video, video.videoWidth, video.videoHeight, 800);
        if (code) return this.finish(code);
      }
      window.setTimeout(tick, 150);
    };
    tick();
  }
}

function readFrame(ctx: CanvasRenderingContext2D, source: CanvasImageSource, w: number, h: number, max: number): string | null {
  const scale = Math.min(1, max / Math.max(w, h));
  const { canvas } = ctx;
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
  return hit?.data.startsWith(`obsidian://${PROTOCOL}`) ? hit.data : null;
}

async function readPhoto(file: File): Promise<string | null> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const ctx = createEl("canvas").getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    // Photos of screens have moiré patterns that some sizes blur away better than others.
    for (const max of [1000, 700, 1600, 2400]) {
      const code = readFrame(ctx, img, img.naturalWidth, img.naturalHeight, max);
      if (code) return code;
    }
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function drawQr(canvas: HTMLCanvasElement, text: string): void {
  const qr = qrcode(0, "L");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 4;
  const px = 8;
  canvas.width = canvas.height = (n + quiet * 2) * px;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  // Always dark on white, whatever the theme: many scanners can't read inverted codes.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#000";
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * px, (r + quiet) * px, px, px);
}
