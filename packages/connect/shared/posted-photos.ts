import { isObject, type AdapterSource, type Copy, type Json, type PhotosAdapter, type PhotoView } from "@lifestreamprotocol/core";

export const POSTED = "img";
export const POSTED_FILE = "img-file";
const BLOB = /^sha256:[0-9a-f]{64}$/u;

interface File {
  sha256: string;
  media_type: string;
  bytes: number | null;
}

export const postedPhotos: PhotosAdapter = {
  version: "1",
  kinds: [POSTED, POSTED_FILE],
  rank: () => 4,
  copy: (view, source, id) => postedCopy(view, source, id),
  files: (version) => {
    const file = version.kind === POSTED_FILE ? fileOf(version.content) : null;
    return file === null ? [] : [file.sha256];
  },
  image(view, source, version, key) {
    const file = version.kind === POSTED_FILE ? fileOf(version.content) : version.kind === POSTED ? heldFile(view, source, key) : null;
    return file === null || isVideo(file) ? null : file.sha256;
  },
  placedBy: () => null,
  position: (version) => (version.kind === POSTED ? { position: null } : null),
};

function postedCopy(view: PhotoView, source: AdapterSource, id: string): Copy | null {
  const posted = view.head({ source: source.id, kind: POSTED, key: id });
  const held = view.head({ source: source.id, kind: POSTED_FILE, key: id });
  if (posted === undefined || posted.version === "gone" || held === undefined || held.version === "gone") return null;
  const file = fileOf(view.version(held.version).content);
  if (file === null) return null;
  const original = { sha256: file.sha256, media_type: file.media_type };
  return {
    id, records: [{ source: source.id, kind: POSTED, key: id }, { source: source.id, kind: POSTED_FILE, key: id }],
    at_ms: posted.start_ms, cloud: null, names: [id], video: isVideo(file),
    originals: [original], renders: [], motion: { renders: [], originals: [] }, duration_ms: null,
    files: [file.sha256], resources: [{ type: "original", name: id, size: file.bytes, files: [file.sha256], refused: false }],
    modified_ms: Number.MIN_SAFE_INTEGER, erased: false,
  };
}

function heldFile(view: PhotoView, source: AdapterSource, key: string): File | null {
  const head = view.head({ source: source.id, kind: POSTED_FILE, key });
  return head === undefined || head.version === "gone" ? null : fileOf(view.version(head.version).content);
}

function fileOf(content: Json): File | null {
  if (!isObject(content) || typeof content.type !== "string" || !content.type.endsWith(`.${POSTED_FILE}`)) return null;
  const blobs = content.blobs;
  const blob = Array.isArray(blobs) && blobs.length === 1 ? blobs[0] : undefined;
  if (!isObject(blob) || typeof blob.hash !== "string" || !BLOB.test(blob.hash) || typeof blob.media_type !== "string") return null;
  const bytes = typeof blob.bytes === "number" && Number.isSafeInteger(blob.bytes) && blob.bytes >= 0 ? blob.bytes : null;
  return { sha256: blob.hash.slice("sha256:".length), media_type: blob.media_type, bytes };
}

function isVideo(file: File): boolean {
  return file.media_type.toLowerCase().startsWith("video/");
}
