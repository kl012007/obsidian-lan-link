import jsQR from "jsqr";
import { App, ButtonComponent, Modal, Notice, Platform, Setting } from "obsidian";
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

const CAMERA_KEY = "lan-link-camera";
/** Phones say which side a camera is on. Most computers don't, so there it goes by its id. */
type Camera = { facingMode?: string; deviceId?: string };
const BACK: Camera = { facingMode: "environment" };
const FRONT: Camera = { facingMode: "user" };

/** Reads a code from live video, a photo, or pasted text.
 * Obsidian for Android has no camera permission, so live video never works there.
 * A photo does, because the phone's own camera app takes it. */
export class ScanModal extends Modal {
  private stream: MediaStream | null = null;
  /** The one in use, or else the one to start with. */
  private camera = BACK;
  private video!: HTMLVideoElement;
  private status!: HTMLElement;
  private switcher!: ButtonComponent;
  private done = false;

  constructor(app: App, private onCode: (code: string) => void) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("lan-link-modal");
    this.setTitle("Scan the other device's code");
    this.video = this.contentEl.createEl("video", { cls: "lan-link-video" });
    const status = (this.status = this.contentEl.createEl("p", { text: "Starting camera…", cls: "setting-item-description" }));
    const photo = this.contentEl.createEl("input", { type: "file" });
    photo.accept = "image/*";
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
    this.camera = (this.app.loadLocalStorage(CAMERA_KEY) as Camera | null) ?? BACK;
    new Setting(this.contentEl)
      .addButton((b) => (this.switcher = b.onClick(() => void this.switchCamera())).buttonEl.hide())
      .addButton((b) =>
        b.setButtonText("Take photo of code").setCta().onClick(() => {
          // iPhones open this camera. Android ignores it and uses the camera app's last one.
          photo.setAttribute("capture", this.camera.facingMode === "user" ? "user" : "environment");
          photo.click();
        })
      );
    new Setting(this.contentEl)
      .addText((t) => t.setPlaceholder("Or paste the code").onChange((v) => (pasted = v)))
      .addButton((b) => b.setButtonText("Connect").onClick(() => pasted.trim() && this.finish(pasted)));
    void this.scan();
  }

  onClose(): void {
    this.done = true;
    this.stopCamera();
    this.contentEl.empty();
  }

  private finish(code: string): void {
    if (this.done) return;
    this.close();
    this.onCode(code);
  }

  private stopCamera(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  /** Shows the first of these cameras that opens. */
  private async startCamera(cameras: Camera[]): Promise<void> {
    const { video, status, switcher } = this;
    this.stopCamera(); // many phones can't have two open
    status.setText("Starting camera…");
    let failed = false;
    for (const camera of cameras) {
      if (this.done) return;
      // After a failure on the other side, its id would only lead to another lens of this side.
      if (failed && camera.deviceId && this.camera.facingMode) continue;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: constraints(camera) });
        if (this.done) return stream.getTracks().forEach((t) => t.stop());
        this.stream = stream;
        video.muted = true;
        video.setAttribute("playsinline", "");
        video.srcObject = stream;
        await video.play();
        const several = (await cameraIds()).length > 1;
        const { facingMode, deviceId } = stream.getVideoTracks()[0].getSettings();
        this.camera = facingMode ? { facingMode } : { deviceId };
        // Only for show, this doesn't change the pixels that get read. Computer cameras face the user too.
        video.toggleClass("is-mirrored", facingMode ? facingMode === "user" : Platform.isDesktopApp);
        status.setText(failed ? "The other camera didn't open. Point this one at the code." : "Point the camera at the code.");
        switcher
          .setButtonText(facingMode === "user" ? "Use back camera" : facingMode ? "Use front camera" : "Switch camera")
          .setDisabled(false)
          .buttonEl.toggle(several);
        return;
      } catch (e) {
        this.stopCamera();
        const { name } = e as Error;
        if (name === "NotAllowedError") break; // goes for every camera, so don't ask again
        if (name !== "OverconstrainedError") failed = true; // that one means there is no such camera
      }
    }
    video.hide();
    switcher.buttonEl.hide();
    status.setText("Take a photo of the code on the other device.");
  }

  private async switchCamera(): Promise<void> {
    this.switcher.setDisabled(true);
    const { facingMode } = this.camera;
    const ids = await cameraIds();
    const at = ids.indexOf(this.stream?.getVideoTracks()[0].getSettings().deviceId ?? "");
    const others: Camera[] = [...ids, ...ids].slice(at + 1, at + ids.length).map((deviceId) => ({ deviceId }));
    if (facingMode) others.unshift(facingMode === "user" ? { facingMode: "environment" } : FRONT);
    await this.startCamera([...others, this.camera]);
    this.app.saveLocalStorage(CAMERA_KEY, this.camera);
  }

  private async scan(): Promise<void> {
    await this.startCamera([...new Set([this.camera, BACK, FRONT])]);
    const { video } = this;
    if (!this.stream) return;
    const canvas = createEl("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    let flip = true;
    const tick = () => {
      if (this.done || !ctx) return;
      if (this.stream && video.videoWidth) {
        const code = readFrame(ctx, video, video.videoWidth, video.videoHeight, 800, (flip = !flip));
        if (code) return this.finish(code);
      }
      window.setTimeout(tick, 150);
    };
    tick();
  }
}

/** Asks for exactly that camera, as Chromium may otherwise open its default one. BACK is only a preference. */
function constraints(camera: Camera): MediaTrackConstraints {
  const { facingMode, deviceId } = camera;
  if (camera === BACK) return BACK;
  return facingMode ? { facingMode: { exact: facingMode } } : { deviceId: { exact: deviceId } };
}

async function cameraIds(): Promise<string[]> {
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  return devices.filter((d) => d.kind === "videoinput").map((d) => d.deviceId);
}

export function readFrame(ctx: CanvasRenderingContext2D, source: CanvasImageSource, w: number, h: number, max: number, flip = false): string | null {
  const scale = Math.min(1, max / Math.max(w, h));
  const { canvas } = ctx;
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  // Mirrored codes can be read too, but jsQR misses more of them when they are tilted.
  if (flip) ctx.setTransform(-1, 0, 0, 1, canvas.width, 0);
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
    for (const flip of [false, true])
      for (const max of [1000, 700, 1600, 2400]) {
        const code = readFrame(ctx, img, img.naturalWidth, img.naturalHeight, max, flip);
        if (code) return code;
      }
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function drawQr(canvas: HTMLCanvasElement, text: string): void {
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
