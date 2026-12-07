import { App } from "@modelcontextprotocol/ext-apps";
import "./image-upload.css";

const MAX_BYTES = 10 * 1024 * 1024;

const fileInput = document.getElementById("file-input") as HTMLInputElement;
const fileLabel = document.getElementById("file-label")!;
const previewEl = document.getElementById("preview") as HTMLImageElement;
const uploadBtn = document.getElementById("upload-btn") as HTMLButtonElement;
const statusEl = document.getElementById("status")!;

let imageType: "cover" | "logo" = "cover";
let base64: string | null = null;

const app = new App({ name: "image-upload", version: "1.0.0" }, {}, { autoResize: true });

function setStatus(text: string, isError = false): void {
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

function resultText(result: any): string {
  const text = result?.content?.find((c: any) => c.type === "text");
  return text && "text" in text ? text.text : "";
}

app.ontoolresult = (result) => {
  try {
    const data = JSON.parse(resultText(result) || "{}");
    if (data.imageType === "logo" || data.imageType === "cover") imageType = data.imageType;
  } catch {
    // Keep the default type; the upload still works.
  }
  fileLabel.textContent = `Choose a ${imageType === "logo" ? "logo" : "cover image"} (PNG or JPEG, up to 10 MB)`;
};

fileInput.addEventListener("change", () => {
  base64 = null;
  uploadBtn.disabled = true;
  previewEl.hidden = true;
  setStatus("");
  const file = fileInput.files?.[0];
  if (!file) return;
  if (file.type !== "image/png" && file.type !== "image/jpeg") return setStatus("Choose a PNG or JPEG image.", true);
  if (file.size > MAX_BYTES) return setStatus("That file is larger than 10 MB.", true);

  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result);
    base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
    previewEl.src = dataUrl;
    previewEl.hidden = false;
    uploadBtn.disabled = false;
  };
  reader.onerror = () => setStatus("The file could not be read.", true);
  reader.readAsDataURL(file);
});

uploadBtn.addEventListener("click", async () => {
  if (!base64) return;
  uploadBtn.disabled = true;
  fileInput.disabled = true;
  setStatus("Uploading…");
  try {
    const result = await app.callServerTool({ name: "upload_custom_image_file", arguments: { data: base64, imageType } });
    if (result.isError) throw new Error(resultText(result) || "Upload failed");
    const { id } = JSON.parse(resultText(result));
    // Silent context, delivered to Claude with the user's next message; sendMessage made hosts overwrite the user's prompt behind a warning.
    await app.updateModelContext({
      content: [{ type: "text", text: `The user uploaded an image from their device in the upload panel: ${imageType} image ID ${id}. Use this ID for the custom card.` }],
    });
    setStatus(`Uploaded (image ID ${id}). Go back to the chat and tell Claude what to do next.`);
  } catch (e: any) {
    setStatus(`Upload failed: ${e.message}`, true);
    uploadBtn.disabled = false;
    fileInput.disabled = false;
  }
});

app.onhostcontextchanged = (ctx) => {
  const dark = ctx.theme === "dark";
  document.documentElement.style.setProperty("--bg", dark ? "#1e1e1e" : "#ffffff");
  document.documentElement.style.setProperty("--fg", dark ? "#e0e0e0" : "#1a1a1a");
  document.documentElement.style.setProperty("--border", dark ? "#444" : "#e0e0e0");
};

app.connect();
