// Photo files on disk, under IMG_DIR (e.g. IMG_DIR=~/patient-status-prod/uploads).
// status_record_photos.file_path holds the path relative to IMG_DIR, so the
// folder can be moved by changing IMG_DIR alone. With IMG_DIR unset, photos
// keep being stored in the database (file_data) as before.
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

// dotenv doesn't expand "~", so do it here (both ~/x and ~\x).
function resolveImgDir() {
  const raw = (process.env.IMG_DIR || "").trim();
  if (!raw) return null;
  const expanded = raw === "~" ? os.homedir() : raw.replace(/^~(?=[\/\\])/, os.homedir());
  return path.resolve(expanded);
}

const IMG_DIR = resolveImgDir();

const isEnabled = () => IMG_DIR !== null;

// Absolute path of a stored relative path — refuses anything that would
// resolve outside IMG_DIR (a tampered file_path like "../../etc/passwd").
function absolutePath(relPath) {
  if (!IMG_DIR) throw new Error("IMG_DIR is not set");
  const abs = path.resolve(IMG_DIR, relPath);
  if (!abs.startsWith(IMG_DIR + path.sep)) throw new Error("photo path outside IMG_DIR");
  return abs;
}

// Writes the photo as <IMG_DIR>/<patient_id>/<YYYY-MM>/<random>.jpg and
// returns its relative path (always with "/" separators).
async function savePhotoFile(buffer, patientId, date = new Date(), ext = ".jpg") {
  if (!IMG_DIR) throw new Error("IMG_DIR is not set");
  const patientDir = String(patientId).replace(/[^0-9A-Za-z_-]/g, "_") || "unknown";
  const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  const relPath = `${patientDir}/${month}/${crypto.randomUUID()}${ext}`;
  const abs = absolutePath(relPath);
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  await fs.promises.writeFile(abs, buffer, { flag: "wx" });
  return relPath;
}

// Deletes a stored photo file; a file that's already gone is fine.
async function removePhotoFile(relPath) {
  if (!relPath) return;
  try {
    await fs.promises.unlink(absolutePath(relPath));
  } catch (e) {
    if (e.code !== "ENOENT") console.warn("removePhotoFile failed:", relPath, e.message);
  }
}

// Called at server start: create IMG_DIR if needed and check it's writable,
// so a wrong path shows up in the log right away rather than on first upload.
function ensureImgDir() {
  if (!IMG_DIR) {
    console.log("[photos] IMG_DIR not set — photos are stored in the database");
    return;
  }
  try {
    fs.mkdirSync(IMG_DIR, { recursive: true });
    fs.accessSync(IMG_DIR, fs.constants.W_OK);
    console.log(`[photos] storing photos in ${IMG_DIR}`);
  } catch (e) {
    console.error(`[photos] IMG_DIR ${IMG_DIR} is not usable: ${e.message}`);
  }
}

module.exports = { IMG_DIR, isEnabled, absolutePath, savePhotoFile, removePhotoFile, ensureImgDir };
