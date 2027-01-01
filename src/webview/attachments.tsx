// Attachments above a message or waiting in the message box: pictures as thumbnails, everything else as a compact tile.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { previewable, readable, type AttachmentView } from '../core/attachments';
import type { HostMessage } from '../core/protocol';
import { CloseIcon } from './schedule';
import { post } from './vscode';

/** Drawn at twice the tile's size, so it stays sharp on a dense screen. */
const THUMB = 144;
/** A small file can unpack into an enormous picture; past this it is not drawn. */
const MAX_PIXELS = 64_000_000;

/** A small square copy, so the original does not stay in memory for every message on screen. `false` when too large to draw. */
async function thumbnail(url: string): Promise<string | null | false> {
  const picture = new Image();
  const loaded = new Promise<boolean>((resolve) => {
    picture.onload = () => resolve(true);
    picture.onerror = () => resolve(false);
  });
  picture.src = url;
  const { naturalWidth: width, naturalHeight: height } = (await loaded) ? picture : { naturalWidth: 0, naturalHeight: 0 };
  if (!width || !height) return null;
  if (width * height > MAX_PIXELS) return false;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = THUMB;
  const side = Math.min(width, height);
  canvas.getContext('2d')?.drawImage(picture, (width - side) / 2, (height - side) / 2, side, side, 0, 0, THUMB, THUMB);
  return canvas.toDataURL('image/webp', 0.85);
}

function FileIcon({ image }: { image: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" aria-hidden="true">
      {image ? <path d="M2.5 3.5h11v9h-11zM3 11l3-3 2.5 2.5L10.5 8 13 10.5M10.8 5.7h.1" /> : <path d="M4 1.5h5L12.5 5v9.5H4zM9 1.5V5h3.5" />}
    </svg>
  );
}

function Enlarged({ name, url, onClose }: { name: string; url: string | null | undefined; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [broken, setBroken] = useState(false);
  useLayoutEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog
      ref={dialog}
      class="image-dialog"
      aria-label={name}
      // Closed through the element, so that focus returns to the thumbnail.
      onClose={onClose}
      onClick={(event) => event.target === event.currentTarget && dialog.current?.close()}
    >
      <div class="image-dialog-head">
        <span title={name}>{name}</span>
        <button type="button" class="icon" aria-label="Close image" title="Close (Escape)" onClick={() => dialog.current?.close()}>
          <CloseIcon />
        </button>
      </div>
      {url && !broken ? (
        <img src={url} alt={name} onError={() => setBroken(true)} />
      ) : (
        <p role="status">{url === undefined ? 'Loading image...' : 'This image cannot be shown.'}</p>
      )}
    </dialog>
  );
}

/** With `onRemove`, one file waiting in the message box: a small tile with its picture, name and a remove button. */
export function Attachments({ itemID, files, onRemove }: { itemID: string; files: readonly AttachmentView[]; onRemove?: () => void }) {
  const row = useRef<HTMLDivElement>(null);
  const [thumbs, setThumbs] = useState<(string | null | false)[]>();
  const [open, setOpen] = useState<number>();
  /** The full picture, held only while it is enlarged. */
  const [full, setFull] = useState<string | null>();
  const opened = useRef<number | undefined>(undefined);
  const pictures = files.some((file) => previewable(file.mime));

  useEffect(() => {
    if (!pictures) return;
    let gone = false;
    let drawn: (string | null | false)[] | undefined;
    const listen = async (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (message?.type !== 'attachments' || message.itemID !== itemID) return;
      if (!drawn) {
        const next: (string | null | false)[] = [];
        // One at a time: unpacked, each can take hundreds of megabytes.
        for (const url of message.images) next.push(url && (await thumbnail(url)));
        if (gone) return;
        // A failed read is tried again when a picture is opened.
        if (next.some((thumb) => thumb !== null)) drawn = next;
        setThumbs(next);
      }
      // Never enlarged when it was too large to draw small.
      if (opened.current !== undefined) setFull(drawn?.[opened.current] === false ? null : (message.images[opened.current] ?? null));
    };
    window.addEventListener('message', listen);
    // Long conversations can hold many pictures; only those scrolled to are read.
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      post({ type: 'loadAttachments', itemID });
    });
    seen.observe(row.current!);
    return () => {
      gone = true;
      seen.disconnect();
      window.removeEventListener('message', listen);
    };
  }, [itemID, pictures]);

  const show = (index: number | undefined) => {
    opened.current = index;
    setFull(undefined);
    setOpen(index);
    if (index !== undefined) post({ type: 'loadAttachments', itemID });
  };

  const openFile = (index: number) => post({ type: 'openAttachment', itemID, index });
  const enlarged = open !== undefined && <Enlarged name={files[open]?.name ?? 'Image'} url={full} onClose={() => show(undefined)} />;
  if (onRemove) {
    const { name, mime, opens } = files[0];
    const label = (
      <>
        {thumbs?.[0] ? <img src={thumbs[0]} alt="" /> : <FileIcon image={previewable(mime)} />}
        <span>{name.split(/[\\/]/).pop() || name}</span>
      </>
    );
    return (
      <div class="draft-file" ref={row} title={name}>
        {previewable(mime) ? (
          <button type="button" class="draft-open" aria-label={`Open image ${name}`} onClick={() => show(0)}>
            {label}
          </button>
        ) : opens || readable(mime) ? (
          <button type="button" class="draft-open" aria-label={`Open ${name}`} onClick={() => openFile(0)}>
            {label}
          </button>
        ) : (
          <span class="draft-open">{label}</span>
        )}
        <button type="button" class="draft-remove" aria-label={`Remove ${name}`} title={`Remove ${name}`} onClick={onRemove}>
          ×
        </button>
        {enlarged}
      </div>
    );
  }

  return (
    <div class="message-files" ref={row} role="group" aria-label="Attachments">
      {files.map((file, index) =>
        previewable(file.mime) ? (
          <button type="button" class="thumb" key={index} title={file.name} aria-label={`Open image ${file.name}`} onClick={() => show(index)}>
            {thumbs?.[index] ? (
              <img src={thumbs[index]!} alt="" />
            ) : (
              <>
                <FileIcon image />
                {thumbs && <span>{file.name}</span>}
              </>
            )}
          </button>
        ) : readable(file.mime) ? (
          <button type="button" class="file-tile" key={index} title={file.name} aria-label={`Open ${file.name}`} onClick={() => openFile(index)}>
            <FileIcon image={false} />
            <span>{file.name}</span>
          </button>
        ) : (
          <span class="file-tile" key={index} title={file.name}>
            <FileIcon image={false} />
            <span>{file.name}</span>
          </span>
        ),
      )}
      {enlarged}
    </div>
  );
}
