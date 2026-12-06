import { captureFrame, type CaptureArgs } from './compose';
import { addExifToBlob } from './exif';
import { createGallery, createIdbStore, makeThumbnail, type Gallery } from './gallery';
import type { CaptureShot } from './types';

export * from './types';
export { captureFrame, coverSourceRect, infoLines, formatDistance } from './compose';
export { insertExif, addExifToBlob, parseExif, buildTiff } from './exif';
export { createGallery, createIdbStore, createMemoryStore, makeThumbnail, MAX_SHOTS, THUMB_SIZE, type Gallery, type ShotStore } from './gallery';
export { createCaptureButton, createGallerySheet, type CaptureButton, type GallerySheet } from './ui';

let defaultGallery: Gallery | null = null;
/** Lazily created gallery backed by IndexedDB ('point-captures'/'shots'). */
export function getGallery(): Gallery {
  return (defaultGallery ??= createGallery(createIdbStore()));
}

/** Full pipeline: compose, embed EXIF, thumbnail, store. */
export async function takeCapture(args: CaptureArgs, gallery: Gallery = getGallery()): Promise<CaptureShot> {
  const raw = await captureFrame(args);
  const blob = await addExifToBlob(raw, args.info);
  const thumbBlob = await makeThumbnail(raw);
  return gallery.add({ blob, thumbBlob, meta: args.info, createdAt: args.info.time });
}
