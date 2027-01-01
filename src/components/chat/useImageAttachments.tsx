import { basename } from "@/lib/paths";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes, type RefObject } from "react";
import { Plus } from "@/icons";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { attachments as attachmentsApi, files as filesApi, fs, type FileFacts, type FileInput, type ImageInput } from "@/lib/api";
import { CLOUD_MAX_IMAGES } from "@/lib/cloudComposer";
import { hasTextPreview, isDrawableImage, textSnippet, TEXT_PREVIEW_BYTES } from "./AttachmentPreview";
import { admit, type Offered, type Refusal } from "@/lib/attachmentRules";
import { announceAdmission } from "@/lib/attachmentNotices";
import { showError } from "@/lib/errorToasts";
import { registerWindowDraft } from "@/lib/windowDrafts";
import { registerFileDropTarget } from "@/lib/fileDrop";
import { getPrefs } from "@/lib/prefs";
import { readClipboardFilePaths } from "@/lib/clipboard";
import {
  countLines,
  extractClipboardPaths,
  formatPathMentions,
  htmlTableToTsv,
  LONG_PASTE_THRESHOLD,
  longPasteLabel,
  makeLongPasteFile,
  PASTED_TEXT_FILE_RE,
  reencodeImageIfNeeded,
  reencodedLabel,
  type ImageEncoder,
} from "@/lib/smartPaste";

/**
 * One file on the draft, drawn as a chip (PRO-290). Exactly one of `image`,
 * `file` and `refused` is set: an image goes to the agent as an image block,
 * any other file is stored in the session's attachments folder on send, and
 * a refused one stays above the draft, never sent, until it is removed.
 */
export interface Attachment {
  id: string;
  name: string;
  /** An image of a type an agent takes, up to 5 MB: sent with `agent.send`'s images, as before PRO-290. */
  image?: ImageInput;
  /**
   * Its thumbnail (PRO-461): an image block's, also drawn on the message as
   * it sends, or that of an image going as a file. A `blob:` URL is revoked
   * and a media grant (`mediaToken`) closed when the chip goes.
   */
  previewUrl?: string;
  /** The media server's grant behind a picked image file's thumbnail. */
  mediaToken?: string;
  /** Its size in bytes, said on its card. */
  size?: number;
  /** A text file's first lines, its preview. */
  text?: string | null;
  /** Full text content of a long-pasted attachment (for instant preview & "Insert as text"). */
  fullText?: string;
  /** Optional smart-paste annotation shown on the card (e.g. re-encoded MB or pasted char count). */
  note?: string;
  /** Stored with `attachments.store` on send; its `FileRef` goes with the message. */
  file?: FileInput;
  /** Why it was not attached. It takes no place in the 10. */
  refused?: Refusal;
}

/** Files taken out of the composer for a send, until it is known whether it went (`Attachments.setAside`). */
export interface SetAside {
  images: ImageInput[];
  /** Every other file, for `attachments.store` once the session is known. */
  files: FileInput[];
  /** The images' thumbnails, for the message drawn as sending. */
  previews: { url: string; name?: string }[];
  settle: (sent: boolean) => void;
}

/** Larger images go as files rather than as one huge image block. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** The image types every agent takes as an image block; any other image is attached as a file. */
const AGENT_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export type OfferVerb = "dropped" | "pasted" | "picked";

export interface Attachments {
  /** Every chip above the draft, refused ones included, in the order offered. */
  attachments: Attachment[];
  /** How many files the last offer left out because the message was full; cleared by a removal or a send. */
  notAdded: number;
  /** A cloud tab: images only, nothing is stored, and no file is mentioned by its path. */
  imagesOnly: boolean;
  /** A file is being dragged over the window or the composer frame. */
  dragging: boolean;
  fileRef: RefObject<HTMLInputElement | null>;
  /** Queue browser `File`s (from paste, the DOM drop path, or the hidden picker). */
  addFiles: (list: File[], verb?: OfferVerb) => Promise<void>;
  /** Queue files already read into memory, by the same rules as any other */
  addInputs: (list: FileInput[], notes?: readonly (string | undefined)[]) => Promise<void>;
  /** Paste copied Finder/OS files as `@path` mentions at the caret (⌘⇧V, PRO-238). */
  pasteCopiedPaths: () => Promise<boolean>;
  /** Open the native picker, or the hidden browser picker outside Tauri. */
  chooseFiles: () => Promise<void>;
  remove: (id: string) => void;
  /** Insert text at the composer's caret (e.g. expanding a pasted-text attachment back into the draft). */
  insertText: (text: string) => void;
  /** Release every chip and its preview, after the new-session screen has handed them on. */
  clear: () => void;
  /**
   * Take what will be sent out of the composer for a send that is on its
   * way (#727), keeping it: `settle(true)` lets it go once it is sent,
   * `settle(false)` puts the very same images and files back when it was not.
   */
  setAside: () => SetAside;
  /** The queued images in the shape `agent.send` takes. */
  images: ImageInput[];
  /** The queued files, for `attachments.store`. */
  files: FileInput[];
  /** Why the last file offered was not attached (a cloud tab only), until the queue changes again. */
  notice: string | null;
  /** Spread onto the composer frame so it accepts pasted and dropped files. */
  dropZoneProps: Pick<HTMLAttributes<HTMLElement>, "onPaste" | "onDragEnter" | "onDragOver" | "onDragLeave" | "onDrop">;
}

/** A file offered to the draft: its name and size for the rules, and how to read it once it is admitted. */
interface Candidate extends Offered {
  size: number;
  read: () => Promise<Omit<Attachment, "id" | "name"> | null>;
}

let lastId = 0;
const nextId = () => `attachment-${++lastId}`;

function readBase64(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error ?? new Error(`${file.name} could not be read`));
    reader.readAsDataURL(file);
  });
}

const takenAsImage = (mediaType: string | undefined, size: number) => !!mediaType && AGENT_IMAGE_TYPES.has(mediaType) && size <= MAX_IMAGE_BYTES;

/** A text file's first lines, from its first few kilobytes; null when they cannot be read. */
async function headText(f: File): Promise<string | null> {
  try {
    return textSnippet(await f.slice(0, TEXT_PREVIEW_BYTES).text());
  } catch {
    return null;
  }
}

/** A pasted or DOM-dropped `File`: its bytes go with it, as an image or as a file. */
function browserCandidate(f: File, note?: string, encoder?: ImageEncoder | null, fullText?: string): Candidate {
  return {
    name: f.name,
    size: f.size,
    read: async () => {
      const processed = await reencodeImageIfNeeded(f, encoder);
      const actual = processed.file;
      const resolvedNote = processed.reencoded ? reencodedLabel(processed.reencoded) : note;
      const data = await readBase64(actual);
      if (takenAsImage(actual.type, actual.size)) {
        return {
          image: { mediaType: actual.type, data, name: actual.name },
          previewUrl: URL.createObjectURL(actual),
          size: actual.size,
          ...(resolvedNote ? { note: resolvedNote } : {}),
        };
      }
      const file: FileInput = { name: actual.name, data, ...(actual.type ? { mediaType: actual.type } : {}) };
      if (actual.type.startsWith("image/") || isDrawableImage(actual.name)) {
        return { file, previewUrl: URL.createObjectURL(actual), size: actual.size, ...(resolvedNote ? { note: resolvedNote } : {}) };
      }
      if (hasTextPreview(actual.name)) {
        return {
          file,
          text: await headText(actual),
          ...(fullText !== undefined ? { fullText } : {}),
          size: actual.size,
          ...(resolvedNote ? { note: resolvedNote } : {}),
        };
      }
      return { file, ...(fullText !== undefined ? { fullText } : {}), size: actual.size, ...(resolvedNote ? { note: resolvedNote } : {}) };
    },
  };
}

/** A picked or window-dropped path, as `attachments.inspect` found it: an image is read here, any other file is copied by the store. */
function pathCandidate(facts: FileFacts): Candidate {
  return {
    name: facts.name,
    size: facts.size,
    read: async () => {
      if (takenAsImage(facts.mediaType, facts.size)) {
        const img = await filesApi.readImage(facts.path);
        if (img) return { image: { mediaType: img.mediaType, data: img.data, name: img.name }, previewUrl: `data:${img.mediaType};base64,${img.data}` };
      }
      return { file: { name: facts.name, path: facts.path }, ...(await pathPreview(facts)) };
    },
  };
}

const baseName = basename;

/** How many bytes a base64 text decodes to. */
const base64Bytes = (data: string) => Math.max(0, Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0));

/**
 * The preview of a picked or dropped file that goes as a file (PRO-461): an
 * image's thumbnail through the media server, which streams it without
 * reading it here, or a text file's first lines. Nothing when neither is
 * possible; the card then says the file's type and size.
 */
async function pathPreview(facts: FileFacts): Promise<Pick<Attachment, "previewUrl" | "mediaToken" | "text">> {
  try {
    if (isDrawableImage(facts.name)) {
      const cut = Math.max(facts.path.lastIndexOf("/"), facts.path.lastIndexOf("\\"));
      const media = await fs.openMedia(facts.path.slice(0, cut) || "/", facts.path.slice(cut + 1));
      return media?.url ? { previewUrl: media.url, mediaToken: media.token } : {};
    }
    if (hasTextPreview(facts.name)) {
      const file = await fs.readText(facts.path);
      return file && !file.binary ? { text: textSnippet(file.content.slice(0, TEXT_PREVIEW_BYTES)) } : {};
    }
  } catch {
    // No preview: the card names the file instead.
  }
  return {};
}

/** Files handed to a tab whose view is not there yet to take them, and the views that are. */
const carried = new Map<string, Attachment[]>();
const takers = new Map<string, (items: Attachment[]) => void>();

/** Puts files queued in one tab's composer into `tabId`'s, as a switch of agent does with what was typed. */
function carryAttachments(tabId: string, items: Attachment[]) {
  const take = takers.get(tabId);
  if (take) take(items);
  else carried.set(tabId, [...(carried.get(tabId) ?? []), ...items]);
}

/** A session tab owns its queue while the chat composer is unmounted in terminal view. */
export function useAttachmentDraft(protectWindow = true, tabId?: string) {
  const [attachments, setAttachmentState] = useState<Attachment[]>([]);
  const current = useRef(attachments);
  // Keep the preservation check and the count current even between an async
  // file read and React's next render. Every queue edit goes through this.
  const setAttachments = useCallback((change: (items: Attachment[]) => Attachment[]) => {
    current.current = change(current.current);
    setAttachmentState(current.current);
  }, []);
  const pendingInput = useRef(0);
  // The queue files being read now were offered to, and the tab it has gone to since, if it has.
  const queue = useRef<{ movedTo: string | null }>({ movedTo: null });
  const moveTo = useCallback((to: string) => {
    const files = current.current;
    queue.current.movedTo = to;
    queue.current = { movedTo: null };
    if (!files.length) return;
    setAttachments(() => []);
    carryAttachments(to, files);
  }, [setAttachments]);
  // Places taken by files admitted but still being read, so two offers close together cannot both fill the last places.
  const reading = useRef(0);
  const [notAdded, setNotAdded] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const aside = useRef(0);
  useLayoutEffect(() => protectWindow ? registerWindowDraft(() =>
    current.current.some((a) => !a.refused) || aside.current > 0 || pendingInput.current > 0,
  ) : undefined, [protectWindow]);
  useLayoutEffect(() => {
    if (!tabId) return;
    const take = (items: Attachment[]) => setAttachments((list) => [...list, ...items]);
    takers.set(tabId, take);
    const waiting = carried.get(tabId);
    if (waiting) {
      carried.delete(tabId);
      take(waiting);
    }
    return () => {
      if (takers.get(tabId) === take) takers.delete(tabId);
    };
  }, [setAttachments, tabId]);
  // Keep the draft handle referentially stable across unrelated parent renders so
  // callbacks and Composer props do not churn when the attachment queue has not changed.
  return useMemo(
    () => ({ attachments, current, setAttachments, queue, moveTo, pendingInput, reading, aside, notAdded, setNotAdded, notice, setNotice }),
    [attachments, setAttachments, moveTo, notAdded, notice],
  );
}

export type AttachmentDraft = ReturnType<typeof useAttachmentDraft>;

/**
 * Everything a composer needs to carry files with a prompt (PRO-290): the
 * chips, the native and browser pickers, paste, and both drop paths. Any
 * file attaches, up to 10 a message (`attachmentRules.admit`); a reserved
 * name or an oversized file is refused and shown red; what did not fit is
 * counted and said in a toast. Dropped paths reach the app through the Tauri
 * window, not the DOM; a folder dropped there becomes an `@path` mention.
 *
 * A tab on a runtime that takes images only (`mentionFiles` and `anyFile`
 * false: a cloud workspace from before `composer/4`) takes images only:
 * nothing is stored for it, and its own limit of 8 is checked on upload. A
 * machine or cloud tab whose runtime takes files (`mentionFiles` false,
 * `anyFile` true; PRO-407, #1329) takes any file by the same rules as a local
 * tab; a dropped file is uploaded to the runtime when the message is sent
 * rather than mentioned by its path here, and a dropped folder is left out,
 * since its path here names nothing there.
 *
 * Shared by the in-session composer and the new-session screen so the first
 * prompt of a session can carry files like every one after it.
 */
export function useAttachments({
  sharedDraft,
  textareaRef,
  draft,
  onDraftChange,
  mentionFiles = true,
  anyFile = mentionFiles,
  disabledReason = null,
  imageEncoder,
}: {
  sharedDraft?: AttachmentDraft;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  onDraftChange: (v: string) => void;
  /**
   * False when the agent does not run on this computer (a cloud tab): only
   * images attach, and a dropped file that is not one is left alone, since
   * its path here names nothing there.
   */
  mentionFiles?: boolean;
  /**
   * Any file attaches, not only images (PRO-407). Defaults to
   * `mentionFiles`: true for a local tab, false for a cloud tab. A machine
   * tab sets it without `mentionFiles`.
   */
  anyFile?: boolean;
  /** When non-null, rejects paste/drop/pick file ingestion and surfaces this inline notice instead. */
  disabledReason?: string | null;
  /** Optional custom image encoder for re-encoding oversized images (used by tests). */
  imageEncoder?: ImageEncoder | null;
}): Attachments {
  const imagesOnly = !anyFile;
  const localDraft = useAttachmentDraft(sharedDraft === undefined);
  const { attachments, current, setAttachments, queue, pendingInput, reading, aside, notAdded, setNotAdded, notice, setNotice } = sharedDraft ?? localDraft;
  /** What a read queues, given once it is done: into this tab, or the one its queue moved to meanwhile. */
  const readInput = useCallback(async (read: (put: (items: Attachment[]) => void) => Promise<void>) => {
    const offeredTo = queue.current;
    pendingInput.current++;
    try {
      await read((items) => {
        if (offeredTo.movedTo) carryAttachments(offeredTo.movedTo, items);
        else setAttachments((list) => [...list, ...items]);
      });
    } finally { pendingInput.current--; }
  }, [pendingInput, queue, setAttachments]);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // The drop target is registered once, so it reads the draft through a ref
  // rather than taking it as a dependency — otherwise every keystroke tore
  // the registration down and built another.
  const latest = useRef({ draft, onDraftChange });
  latest.current = { draft, onDraftChange };

  const mention = useCallback((paths: string[]) => {
    if (!paths.length) return;
    const { draft: now, onDraftChange: change } = latest.current;
    const sep = now && !/\s$/.test(now) ? " " : "";
    const formatted = formatPathMentions(paths);
    if (!formatted) return;
    change(now + sep + formatted + " ");
  }, []);

  const insertAtCaret = useCallback((text: string) => {
    const el = textareaRef.current;
    const { draft: now, onDraftChange: change } = latest.current;
    const start = el?.selectionStart ?? now.length;
    const end = el?.selectionEnd ?? start;
    const next = now.slice(0, start) + text + now.slice(end);
    change(next);
    const pos = start + text.length;
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(pos, pos);
    });
  }, [textareaRef]);

  /** Admit an offer by the rules, read what was admitted, and put every chip up in the order offered. */
  const offer = useCallback(async (items: Candidate[], verb: OfferVerb, put: (items: Attachment[]) => void) => {
    if (!items.length) return;
    const queued = current.current.filter((a) => !a.refused).length + reading.current;
    const admission = admit(queued, items);
    setNotAdded(admission.notAdded.length);
    announceAdmission(items.length, admission, verb);
    reading.current += admission.attached.length;
    let read: (Omit<Attachment, "id" | "name"> | null)[];
    try {
      read = await Promise.all(admission.attached.map((item) => item.read().catch((error) => {
        showError(`Couldn't attach ${item.name}`, error);
        return null;
      })));
    } finally {
      reading.current -= admission.attached.length;
    }
    const readOf = new Map(admission.attached.map((item, index) => [item, read[index]]));
    const refusedOf = new Map(admission.refused.map(({ item, reason }) => [item, reason]));
    const added: Attachment[] = [];
    for (const item of items) {
      const reason = refusedOf.get(item);
      const body = readOf.get(item);
      if (reason) added.push({ id: nextId(), name: item.name, refused: reason });
      else if (body) added.push({ id: nextId(), name: item.name, size: item.size, ...body });
    }
    if (added.length) put(added);
  }, [current, reading, setNotAdded]);

  // A cloud tab takes images and nothing else, capped at CLOUD_MAX_IMAGES immediately on attach.
  const addCloudImages = useCallback(async (images: (Omit<Attachment, "id"> | null)[], skipped: string[], put: (items: Attachment[]) => void) => {
    const valid = images.filter((a): a is Omit<Attachment, "id"> => !!a);
    const existing = current.current.filter((a) => !a.refused && !!a.image).length;
    const room = Math.max(0, CLOUD_MAX_IMAGES - existing);
    const kept = valid.slice(0, room);
    const overflow = valid.length - kept.length;
    for (const dropped of valid.slice(room)) {
      if (dropped.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(dropped.previewUrl);
    }
    if (kept.length) put(kept.map((a) => ({ ...a, id: nextId() })));
    setNotAdded(overflow);
    if (overflow > 0) {
      const limitMsg = `At most ${CLOUD_MAX_IMAGES} images can be attached to one message.`;
      setNotice(skipped.length ? `${limitMsg} ${notAttached(skipped)}` : limitMsg);
    } else {
      setNotice(skipped.length ? notAttached(skipped) : null);
    }
  }, [current, setNotAdded, setNotice]);

  const addFiles = useCallback((list: File[], verb: OfferVerb = "dropped", notes?: readonly (string | undefined)[], fullTexts?: readonly (string | undefined)[]) => readInput(async (put) => {
    if (disabledReason) {
      if (list.length) setNotice(disabledReason);
      return;
    }
    if (!imagesOnly) return offer(list.map((f, index) => browserCandidate(f, notes?.[index], imageEncoder, fullTexts?.[index])), verb, put);
    const skipped: string[] = [];
    const images: Omit<Attachment, "id">[] = [];
    for (const f of list) {
      if (!f.type.startsWith("image/")) {
        skipped.push(f.name);
        continue;
      }
      const processed = await reencodeImageIfNeeded(f, imageEncoder);
      const actual = processed.file;
      if (actual.size > MAX_IMAGE_BYTES) {
        skipped.push(f.name);
        continue;
      }
      const data = await readBase64(actual);
      images.push({
        name: actual.name,
        size: actual.size,
        image: { mediaType: actual.type, data, name: actual.name },
        previewUrl: URL.createObjectURL(actual),
        ...(processed.reencoded ? { note: reencodedLabel(processed.reencoded) } : {}),
      });
    }
    await addCloudImages(images, skipped, put);
  }), [disabledReason, imagesOnly, offer, addCloudImages, readInput, imageEncoder, setNotice]);

  const addInputs = useCallback((list: FileInput[], notes?: readonly (string | undefined)[]) => readInput(async (put) => {
    if (disabledReason) {
      if (list.length) setNotice(disabledReason);
      return;
    }
    if (imagesOnly) {
      const skipped: string[] = [];
      const images: Omit<Attachment, "id">[] = [];
      for (let index = 0; index < list.length; index++) {
        const file = list[index];
        const size = base64Bytes(file.data ?? "");
        if (file.data && takenAsImage(file.mediaType, size)) {
          images.push({
            name: file.name,
            size,
            image: { mediaType: file.mediaType!, data: file.data, name: file.name },
            previewUrl: `data:${file.mediaType};base64,${file.data}`,
            ...(notes?.[index] ? { note: notes[index] } : {}),
          });
        } else {
          skipped.push(file.name);
        }
      }
      await addCloudImages(images, skipped, put);
      return;
    }
    await offer(list.map((file, index): Candidate => {
      const size = base64Bytes(file.data ?? "");
      return {
        name: file.name,
        size,
        read: async () => {
          if (file.data && takenAsImage(file.mediaType, size)) {
            return {
              image: { mediaType: file.mediaType!, data: file.data, name: file.name },
              previewUrl: `data:${file.mediaType};base64,${file.data}`,
              ...(notes?.[index] ? { note: notes[index] } : {}),
            };
          }
          return { file, ...(notes?.[index] ? { note: notes[index] } : {}) };
        },
      };
    }), "picked", put);
  }), [disabledReason, imagesOnly, offer, addCloudImages, readInput, setNotice]);

  const addPaths = useCallback(
    (paths: string[], verb: OfferVerb = "dropped") => readInput(async (put) => {
      if (disabledReason) {
        if (paths.length) setNotice(disabledReason);
        return;
      }
      if (imagesOnly) {
        const skipped: string[] = [];
        const images: Omit<Attachment, "id">[] = [];
        for (const path of paths) {
          const img = await filesApi.readImage(path).catch(() => null);
          if (img) images.push({ name: img.name, size: Math.floor((img.data.length * 3) / 4), image: { mediaType: img.mediaType, data: img.data, name: img.name }, previewUrl: `data:${img.mediaType};base64,${img.data}` });
          else skipped.push(baseName(path));
        }
        await addCloudImages(images, skipped, put);
      } else {
        let facts: FileFacts[];
        try {
          facts = await attachmentsApi.inspect(paths);
        } catch (error) {
          showError(paths.length === 1 ? `Couldn't attach ${baseName(paths[0])}` : `Couldn't attach ${paths.length} files`, error);
          return;
        }
        // Real folders are not attached: on local tabs the agent is pointed at them via `@path`,
        // while missing or unreadable files (e.g. a vanished macOS temp screenshot) are reported
        // as an attachment error instead of being dumped into the composer as a broken `@path`.
        const unreadable = facts.filter((f) => f.unreadable);
        const folders = unreadable.filter((f) =>
          f.isDir === true || (f.isDir === undefined && !/\.[a-z0-9]{1,8}$/i.test(f.name || baseName(f.path))),
        );
        const failedFiles = unreadable.filter((f) => !folders.includes(f));
        if (mentionFiles) {
          mention(folders.map((f) => f.path));
        } else {
          setNotice(folders.length ? notAttachedFolders(folders.map((f) => f.name || baseName(f.path))) : null);
        }
        if (failedFiles.length) {
          showError(
            failedFiles.length === 1
              ? `Couldn't attach ${failedFiles[0].name || baseName(failedFiles[0].path)}`
              : `Couldn't attach ${failedFiles.length} files`,
            new Error("The file could not be read or was removed before it could be attached."),
          );
        }
        await offer(facts.filter((f) => !f.unreadable).map(pathCandidate), verb, put);
      }
      textareaRef.current?.focus();
    }),
    [disabledReason, textareaRef, imagesOnly, mentionFiles, mention, offer, addCloudImages, readInput, setNotice],
  );

  const pasteCopiedPaths = useCallback(async (): Promise<boolean> => {
    const paths = await readClipboardFilePaths();
    if (!paths.length) return false;
    if (disabledReason) {
      setNotice(disabledReason);
      return true;
    }
    if (!mentionFiles) {
      await addPaths(paths, "pasted");
      return true;
    }
    const formatted = formatPathMentions(paths);
    if (!formatted) return false;
    const { draft: now } = latest.current;
    const start = textareaRef.current?.selectionStart ?? now.length;
    const needsLeadingSpace = start > 0 && !/\s$/.test(now.slice(0, start));
    insertAtCaret(`${needsLeadingSpace ? " " : ""}${formatted} `);
    return true;
  }, [disabledReason, mentionFiles, addPaths, insertAtCaret, textareaRef, setNotice]);

  const chooseFiles = useCallback(() => readInput(async () => {
    if (disabledReason) {
      setNotice(disabledReason);
      return;
    }
    let selected: string | string[] | null;
    try {
      selected = await openDialog({ multiple: true, title: "Attach files" });
    } catch {
      // The hidden browser picker keeps the composer usable outside Tauri.
      fileRef.current?.click();
      return;
    }
    if (!selected) return;
    await addPaths(Array.isArray(selected) ? selected : [selected], "picked");
  }), [disabledReason, addPaths, readInput, setNotice]);

  const release = (item: Attachment) => {
    if (item.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
    const token = item.mediaToken;
    if (token) void Promise.resolve().then(() => fs.closeMedia(token)).catch(() => {});
  };

  const remove = useCallback((id: string) => {
    setNotAdded(0);
    setAttachments((list) => {
      const removed = list.find((item) => item.id === id);
      if (removed) release(removed);
      return list.filter((item) => item.id !== id);
    });
  }, [setAttachments, setNotAdded]);

  const clear = useCallback(() => {
    setNotice(null);
    setNotAdded(0);
    setAttachments((list) => {
      list.forEach(release);
      return [];
    });
    if (fileRef.current) fileRef.current.value = "";
  }, [setAttachments, setNotAdded, setNotice]);

  // Dropped paths arrive from the window, not the DOM, through the one
  // router every drop target shares (`fileDrop.ts`). A composer takes what
  // lands on it and what lands on nothing else, never what lands on a terminal.
  useEffect(
    () =>
      registerFileDropTarget({
        element: () => textareaRef.current?.parentElement ?? null,
        anywhere: true,
        onDragChange: setDragging,
        onDrop: (paths) => addPaths(paths, "dropped"),
      }),
    [addPaths, textareaRef],
  );

  // Each image is one object for as long as it is queued, set aside and put
  // back included: a send tried again hands over the very same images, which
  // is how a cloud tab knows not to upload them as new ones.
  const sendable = useMemo(() => attachments.filter((a) => !a.refused), [attachments]);
  const images = useMemo(() => sendable.flatMap((a) => (a.image ? [a.image] : [])), [sendable]);
  const files = useMemo(() => sendable.flatMap((a) => (a.file ? [a.file] : [])), [sendable]);

  const setAside = useCallback((): SetAside => {
    const taken = current.current.filter((a) => !a.refused);
    // A refused chip was about this message: it goes once the message has.
    const refusedThen = new Set(current.current.filter((a) => a.refused).map((a) => a.id));
    const ids = new Set(taken.map((a) => a.id));
    setNotAdded(0);
    if (taken.length) setAttachments((list) => list.filter((item) => !ids.has(item.id)));
    if (fileRef.current) fileRef.current.value = "";
    aside.current++;
    let settled = false;
    return {
      images: taken.flatMap((a) => (a.image ? [a.image] : [])),
      files: taken.flatMap((a) => (a.file ? [a.file] : [])),
      previews: taken.flatMap((a) => (a.image && a.previewUrl ? [{ url: a.previewUrl, name: a.name }] : [])),
      settle: (sent) => {
        if (settled) return;
        settled = true;
        aside.current--;
        if (sent) {
          taken.forEach(release);
          if (refusedThen.size) setAttachments((list) => list.filter((item) => !refusedThen.has(item.id)));
        } else if (taken.length) {
          setAttachments((list) => [...taken, ...list.filter((item) => !ids.has(item.id))]);
        }
      },
    };
  }, [aside, current, setAttachments, setNotAdded]);

  const pendingPasteIndices = useRef<Set<number>>(new Set());
  const attachLongText = useCallback((text: string) => {
    const used = new Set<number>(pendingPasteIndices.current);
    for (const item of current.current) {
      const match = PASTED_TEXT_FILE_RE.exec(item.name);
      if (match) used.add(match[1] ? Number(match[1]) : 1);
    }
    let index = 1;
    while (used.has(index)) index += 1;
    pendingPasteIndices.current.add(index);
    const file = makeLongPasteFile(text, index);
    const note = longPasteLabel(text.length, countLines(text));
    void addFiles([file], "pasted", [note], [text]).finally(() => {
      pendingPasteIndices.current.delete(index);
    });
  }, [addFiles, current]);

  const dropZoneProps = useMemo<Attachments["dropZoneProps"]>(
    () => ({
      onPaste: (e) => {
        if (e.defaultPrevented) return;
        const list = [...e.clipboardData.files];
        if (list.length) {
          e.preventDefault();
          void addFiles(list, "pasted");
          return;
        }
        const html = e.clipboardData.getData?.("text/html") ?? "";
        const plain = e.clipboardData.getData?.("text/plain") ?? "";
        const tsv = html ? htmlTableToTsv(html) : null;
        if (tsv !== null) {
          e.preventDefault();
          if (!disabledReason && !imagesOnly && getPrefs().longPasteAsAttachment && tsv.length > LONG_PASTE_THRESHOLD) {
            attachLongText(tsv);
          } else {
            insertAtCaret(tsv);
          }
          return;
        }
        if (!disabledReason && !imagesOnly && getPrefs().longPasteAsAttachment && plain.length > LONG_PASTE_THRESHOLD) {
          e.preventDefault();
          attachLongText(plain);
          return;
        }
        // Fallback: if clipboard carries file URIs without plain text, insert `@path`s locally or upload on remote tabs.
        if (!plain) {
          const uriPaths = extractClipboardPaths(e.clipboardData);
          if (uriPaths.length) {
            e.preventDefault();
            if (disabledReason) {
              setNotice(disabledReason);
            } else if (!mentionFiles) {
              void addPaths(uriPaths, "pasted");
            } else {
              const formatted = formatPathMentions(uriPaths);
              if (formatted) insertAtCaret(`${formatted} `);
            }
          }
        }
      },
      onDragEnter: (e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        if (!disabledReason) setDragging(true);
      },
      onDragOver: (e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = disabledReason ? "none" : "copy";
        if (!disabledReason) setDragging(true);
      },
      onDragLeave: (e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDragging(false);
      },
      onDrop: (e) => {
        const list = [...e.dataTransfer.files];
        if (!list.length) return;
        e.preventDefault();
        setDragging(false);
        if (disabledReason) {
          setNotice(disabledReason);
          return;
        }
        void addFiles(list, "dropped");
      },
    }),
    [addFiles, addPaths, attachLongText, disabledReason, imagesOnly, insertAtCaret, mentionFiles, setNotice],
  );

  // One stable object per change, so a composer's send callback can list it
  // as a dependency without being rebuilt on every render.
  return useMemo(
    () => ({ attachments, notAdded, imagesOnly, dragging, fileRef, addFiles, addInputs, pasteCopiedPaths, chooseFiles, remove, insertText: insertAtCaret, clear, setAside, images, files, notice, dropZoneProps }),
    [attachments, notAdded, imagesOnly, dragging, addFiles, addInputs, pasteCopiedPaths, chooseFiles, remove, insertAtCaret, clear, setAside, images, files, notice, dropZoneProps],
  );
}

/** Said when a cloud tab's composer leaves a file out: it takes images only, and nothing is mentioned by its path here. */
export function notAttached(names: string[]): string {
  const what = names.length === 1 ? `${names[0]} was` : `${names.length} files were`;
  return `${what} not attached: only images (PNG, JPEG, GIF, WebP) up to 5 MB can be sent to a cloud agent.`;
}

/** Said for a folder (or anything not a regular file) dropped on a tab whose agent runs on another computer (PRO-407). */
export function notAttachedFolders(names: string[]): string {
  const what = names.length === 1 ? `${names[0]} was` : `${names.length} items were`;
  return `${what} not attached: only files can be sent to an agent on another computer, not folders.`;
}

/** The overlay that names what a drop does, shown while a file hovers the frame. */
export function DropHint({ dragging, mentionFiles = true }: { dragging: boolean; mentionFiles?: boolean }) {
  if (!dragging) return null;
  return (
    <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-2xl bg-composer text-body text-muted-foreground">
      {mentionFiles ? "Drop files to attach" : "Drop images to attach"}
    </div>
  );
}

/** The attach button and the hidden browser picker behind it. */
export function AttachButton({ attach, disabled = false, hideButton = false }: { attach: Attachments; disabled?: boolean; hideButton?: boolean }) {
  return (
    <>
      <input
        ref={attach.fileRef}
        type="file"
        // Any file attaches; a cloud tab still takes images only.
        accept={attach.imagesOnly ? "image/*" : undefined}
        multiple
        hidden
        onChange={(e) => {
          const list = e.target.files ? [...e.target.files] : [];
          // A cleared input lets the same file be selected again after a
          // send or removal; browsers do not emit change otherwise.
          e.target.value = "";
          if (list.length) void attach.addFiles(list, "picked");
        }}
      />
      {!hideButton && (
        <WithTooltip label="Add context or attach files">
          <Button variant="ghost" size="icon-sm" aria-label="Attach files" className="shrink-0 rounded-full" disabled={disabled} onClick={() => void attach.chooseFiles()}>
            <Plus />
          </Button>
        </WithTooltip>
      )}
    </>
  );
}
