// Attachments: pictures are made smaller here, before they travel.

import { upload, said } from './api';
import { start } from './state';
import type { Attachment } from './types';

export const MOST = 5;
/** What the model can make use of. Larger pictures only cost more. */
const LONGEST = 2_000;
const SMALL = 256;

export interface Attached {
  key: number;
  name: string;
  kind: Attachment['kind'];
  /** The address of a small picture of it. */
  picture?: string;
  /** Once it has arrived. */
  file?: Attachment;
  problem?: string;
}

let counter = 0;

/** Some servers cannot take any, see `largest_file` in src/config.rs. */
export const attachable = (): boolean => start.value!.largest_file > 0;

/** Something that was chosen, dropped or pasted. `change` is told whatever happens to it. */
export function attach(file: File, change: (it: Attached) => void): Attached {
  const kind = file.type.startsWith('image/') ? 'image' : file.type === 'application/pdf' ? 'pdf' : 'text';
  let it: Attached = { key: ++counter, name: file.name || 'Picture', kind };
  const put = (changes: Partial<Attached>) => change((it = { ...it, ...changes }));
  void (async () => {
    let preview: Blob | null = null;
    let content: Blob = file;
    try {
      if (kind === 'image') {
        const picture = await createImageBitmap(file).catch(() => null);
        if (picture) {
          content = await smaller(picture, file);
          preview = await drawn(picture, SMALL, 'image/jpeg', 0.8);
          picture.close();
          if (preview) put({ picture: URL.createObjectURL(preview) });
        }
      }
      const most = start.value!.largest_file;
      if (content.size > most) return put({ problem: `This file is too large. ${Math.floor(most / 1_000_000)} MB are the most` });
      const stored = await upload<Attachment>('POST', `/files?name=${encodeURIComponent(it.name)}`, content);
      put({ file: { ...stored, preview: !!preview }, kind: stored.kind });
      // Only for looking at it later.
      if (preview) await upload('PUT', `/files/${stored.id}/preview`, preview).catch(() => {});
    } catch (error) {
      put({ problem: said(error) });
    }
  })();
  return it;
}

/** A long text becomes an attachment, so that the chat stays readable. */
export const asFile = (text: string): File => new File([text], 'Pasted text.txt', { type: 'text/plain' });

/** Photos are always drawn anew: that way the place where they were taken stays at home. */
async function smaller(picture: ImageBitmap, file: File): Promise<Blob> {
  const fits = Math.max(picture.width, picture.height) <= LONGEST && file.size < 3_500_000;
  if (fits && /^image\/(png|webp|gif)$/.test(file.type)) return file;
  // Pictures of a screen stay sharp as PNG. When that gets too large, a photo does.
  const png = file.type === 'image/png' ? await drawn(picture, LONGEST, 'image/png') : null;
  if (png && png.size < 3_500_000) return png;
  return (await drawn(picture, LONGEST, 'image/jpeg', 0.88)) ?? file;
}

function drawn(picture: ImageBitmap, longest: number, type: string, quality?: number): Promise<Blob | null> {
  const scale = Math.min(1, longest / Math.max(picture.width, picture.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(picture.width * scale));
  canvas.height = Math.max(1, Math.round(picture.height * scale));
  const pen = canvas.getContext('2d');
  if (!pen) return Promise.resolve(null);
  if (type === 'image/jpeg') {
    // What was see-through would become black.
    pen.fillStyle = '#fff';
    pen.fillRect(0, 0, canvas.width, canvas.height);
  }
  pen.imageSmoothingQuality = 'high';
  pen.drawImage(picture, 0, 0, canvas.width, canvas.height);
  return new Promise((done) => canvas.toBlob(done, type, quality));
}
